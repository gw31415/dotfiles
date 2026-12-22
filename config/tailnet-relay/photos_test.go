package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// photosHome は一時の HOME に、指定した iphoto.search と空の DB、許可リストを置く。
func photosHome(t *testing.T, module string) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	for path, body := range map[string]string{
		"ghq/github.com/gw31415/iPhotoArchive/iphoto/__init__.py": "",
		"ghq/github.com/gw31415/iPhotoArchive/iphoto/search.py":   module,
		".local/share/iphotoarchive/search.sqlite":                "",
		".config/iphotoarchive/allow.json":                        "{}",
	} {
		full := filepath.Join(home, path)
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return home
}

func runPhotos(name string, a args) (string, error) {
	for _, t := range photoTools() {
		if t.name == name {
			c, err := t.run(context.Background(), a)
			if err != nil {
				return "", err
			}
			return c[0]["text"].(string), nil
		}
	}
	return "", errors.New("no tool")
}

// 受け取った引数と起動条件をそのまま返す偽物。
const fakeSearch = `
import json, os, sys
m = json.loads(sys.stdin.readline())
data = {"method": m["method"], "params": m["params"], "argv": sys.argv[1:], "cwd": os.getcwd()}
print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": {"structuredContent": data, "isError": False}}))
`

func TestPhotosCall(t *testing.T) {
	home := photosHome(t, fakeSearch)
	got, err := runPhotos("photos_search", args{"kind": "photo", "limit": float64(3)})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		`"method":"tools/call"`, `"name":"photos_search"`, `"kind":"photo"`, `"limit":3`,
		filepath.Join(home, ".local/share/iphotoarchive/search.sqlite"),
		filepath.Join(home, ".config/iphotoarchive/allow.json"),
		`"cwd":"`, "ghq/github.com/gw31415/iPhotoArchive",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("missing %s in %s", want, got)
		}
	}
	got, err = runPhotos("photos_status", args{})
	if err != nil || !strings.Contains(got, `"status":"ok"`) {
		t.Fatal(got, err)
	}
}

func TestPhotosUnconfigured(t *testing.T) {
	for _, missing := range []string{
		"ghq/github.com/gw31415/iPhotoArchive/iphoto/search.py",
		".local/share/iphotoarchive/search.sqlite",
		".config/iphotoarchive/allow.json",
	} {
		home := photosHome(t, fakeSearch)
		if err := os.Remove(filepath.Join(home, missing)); err != nil {
			t.Fatal(err)
		}
		got, err := runPhotos("photos_status", args{})
		if err != nil || got != `{"status":"unconfigured"}` {
			t.Errorf("%s: status %q %v", missing, got, err)
		}
		if _, err := runPhotos("photos_search", args{}); !errors.Is(err, errPhotosUnconfigured) {
			t.Errorf("%s: search %v", missing, err)
		}
	}
}

func TestPhotosSafeErrors(t *testing.T) {
	reply := func(data string) string {
		return `print('{"id":1,"result":{"isError":true,"structuredContent":` + data + `}}')`
	}
	for name, c := range map[string]struct{ module, want string }{
		"known":     {reply(`{"error":"not authorized"}`), "not authorized"},
		"unknown":   {reply(`{"error":"/home/secret"}`), "photo search unavailable"},
		"crash":     {`raise RuntimeError("/home/secret")`, "photo search unavailable"},
		"garbage":   {`print("/home/secret")`, "photo search unavailable"},
		"rpc error": {`print('{"id":1,"error":{"message":"/home/secret"}}')`, "photo search unavailable"},
		"too large": {`print("x" * (5 << 20))`, "photo search unavailable"},
		"big result": {`print('{"id":1,"result":{"structuredContent":{"a":"' + "x" * 300000 + '"}}}')`,
			"result too large; use a smaller limit"},
	} {
		photosHome(t, c.module)
		if _, err := runPhotos("photos_search", args{}); err == nil || err.Error() != c.want {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestPhotosTimeout(t *testing.T) {
	photosHome(t, "import time\ntime.sleep(30)")
	start := time.Now()
	_, err := callPhotos(context.Background(), "photos_status", args{}, 200*time.Millisecond)
	if err == nil || err.Error() != "photo search timed out" || time.Since(start) > 10*time.Second {
		t.Fatal(err)
	}
}

// 本物の iphoto.search と合成データで契約を確かめる。IPHOTO_SEARCH_PY を指定したときだけ走る。
func TestPhotosContract(t *testing.T) {
	src := os.Getenv("IPHOTO_SEARCH_PY")
	if src == "" {
		t.Skip("IPHOTO_SEARCH_PY is not set")
	}
	module, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	// publish は合成データを一時の DB に作るためだけに、起動時に一度呼ぶ。
	seed := `
if not Path(sys.argv[1]).stat().st_size:
    publish(sys.argv[1], "g1", [{"assetId": "a1", "versionId": "v1", "capturedAt": "2026-01-01T00:00:00+09:00",
        "kind": "photo", "edited": False, "resources": []}])
    Path(sys.argv[2]).write_text('{"expiresAt": 9999999999, "assetIds": ["a1"]}')

if __name__ == "__main__":`
	photosHome(t, strings.Replace(string(module), `if __name__ == "__main__":`, seed, 1))

	got, err := runPhotos("photos_search", args{"limit": float64(1)})
	if err != nil || !strings.Contains(got, `"assetId":"a1"`) {
		t.Fatal(got, err)
	}
	got, err = runPhotos("photos_status", args{})
	if err != nil || !strings.Contains(got, `"assetCount":1`) {
		t.Fatal(got, err)
	}
	if _, err := runPhotos("photos_search", args{"limit": float64(0)}); err == nil || err.Error() != "invalid limit" {
		t.Fatal(err)
	}
}

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"time"
)

const (
	photosTimeout  = 20 * time.Second
	photosMaxLine  = 65536   // iphoto.search が受け付ける 1 行の上限
	photosMaxReply = 4 << 20 // 同じ結果が text と structuredContent の両方に入る
)

var (
	errPhotosUnconfigured = errors.New("photo search is unconfigured")
	errPhotosUnavailable  = errors.New("photo search unavailable")
	// iphoto.search が返す文言のうち、パスや内部情報を含まない形だけを通す。
	photosSafeError = regexp.MustCompile(`^(invalid [A-Za-z0-9 ]{1,40}|not authorized|unavailable)$`)
)

// 写真メタデータの検索は iPhotoArchive の SEARCH.md の契約に任せる。
// 実行するコマンド、DB、許可リストは固定で、呼び出し側は変えられない。
func photoTools() []tool {
	str := func(desc string) map[string]any { return prop("string", desc) }
	enum := func(v ...string) map[string]any { return map[string]any{"type": "string", "enum": v} }
	generation := str("Generation to read. Default: the latest.")
	return []tool{
		{
			name:        "photos_search",
			description: "Search authorized photo metadata (read only), newest first. Resource filters (role, storage, verification) must all match the same resource. To page, repeat the same filters with cursor set to nextCursor.",
			schema: schema(nil, map[string]any{
				"from":         str("Captured at or after, ISO 8601 with offset."),
				"to":           str("Captured at or before, ISO 8601 with offset."),
				"kind":         enum("photo", "video", "live_photo"),
				"edited":       prop("boolean", "Only edited (true) or unedited (false) assets."),
				"role":         enum("original", "edited", "paired_video", "thumbnail", "adjustment"),
				"storage":      enum("amazon", "restic", "local", "cloud", "both", "missing"),
				"verification": enum("verified", "unverified", "failed"),
				"generation":   generation,
				"limit":        map[string]any{"type": "integer", "minimum": 1, "maximum": 200, "description": "Default 50."},
				"cursor":       str("nextCursor of the previous page."),
			}),
			run: func(ctx context.Context, a args) ([]content, error) {
				out, err := callPhotos(ctx, "photos_search", a, photosTimeout)
				if err != nil {
					return nil, err
				}
				return photosText(out)
			},
		},
		{
			name:        "photos_status",
			description: "Photo metadata search status: the generation, the latest generation and the number of authorized assets. status is unconfigured when search is not set up.",
			schema:      schema(nil, map[string]any{"generation": generation}),
			run: func(ctx context.Context, a args) ([]content, error) {
				out, err := callPhotos(ctx, "photos_status", a, photosTimeout)
				if errors.Is(err, errPhotosUnconfigured) {
					return photosText(map[string]any{"status": "unconfigured"})
				}
				if err != nil {
					return nil, err
				}
				out["status"] = "ok"
				return photosText(out)
			},
		},
	}
}

// 途中で切ると JSON が壊れるので、大きすぎる結果はエラーにする。
func photosText(v map[string]any) ([]content, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return nil, errPhotosUnavailable
	}
	if len(b) > maxText {
		return nil, errors.New("result too large; use a smaller limit")
	}
	return text(string(b)), nil
}

type cappedBuffer struct{ b bytes.Buffer }

func (c *cappedBuffer) Write(p []byte) (int, error) {
	if c.b.Len()+len(p) > photosMaxReply {
		return 0, errPhotosUnavailable
	}
	return c.b.Write(p)
}

func callPhotos(ctx context.Context, name string, a args, timeout time.Duration) (map[string]any, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, errPhotosUnavailable
	}
	repo := filepath.Join(home, "ghq/github.com/gw31415/iPhotoArchive")
	db := filepath.Join(home, ".local/share/iphotoarchive/search.sqlite")
	allow := filepath.Join(home, ".config/iphotoarchive/allow.json")
	for _, path := range []string{filepath.Join(repo, "iphoto/search.py"), db, allow} {
		if _, err := os.Stat(path); errors.Is(err, fs.ErrNotExist) {
			return nil, errPhotosUnconfigured
		} else if err != nil {
			return nil, errPhotosUnavailable
		}
	}
	line, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": map[string]any{"name": name, "arguments": a}})
	if err != nil || len(line) >= photosMaxLine {
		return nil, errors.New("invalid arguments")
	}

	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "python3", "-m", "iphoto.search", db, allow)
	cmd.Dir = repo
	cmd.Env = append(os.Environ(), "PYTHONDONTWRITEBYTECODE=1")
	cmd.Stdin = bytes.NewReader(append(line, '\n'))
	var out cappedBuffer
	cmd.Stdout = &out // stderr はパスを含みうるので捨てる
	cmd.WaitDelay = time.Second
	if err := cmd.Run(); err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, errors.New("photo search timed out")
		}
		return nil, errPhotosUnavailable
	}

	var reply struct {
		ID     int `json:"id"`
		Result *struct {
			Data    map[string]any `json:"structuredContent"`
			IsError bool           `json:"isError"`
		} `json:"result"`
	}
	if json.Unmarshal(out.b.Bytes(), &reply) != nil || reply.ID != 1 || reply.Result == nil || reply.Result.Data == nil {
		return nil, errPhotosUnavailable
	}
	if reply.Result.IsError {
		if msg, _ := reply.Result.Data["error"].(string); photosSafeError.MatchString(msg) {
			return nil, errors.New(msg)
		}
		return nil, errPhotosUnavailable
	}
	return reply.Result.Data, nil
}

package homeaudit

import (
	"bufio"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"

	"github.com/gw31415/dotfiles/automation/internal/paths"
)

type rule struct {
	Kind   string
	Source string
	Paths  []string
}

type row struct {
	Path     string `json:"path"`
	Kind     string `json:"kind"`
	Source   string `json:"source,omitempty"`
	Observed string `json:"observed,omitempty"`
}

func readPolicy(name string) (map[string]rule, error) {
	data, err := os.ReadFile(name)
	if err != nil {
		return nil, err
	}
	var list []rule
	if err := json.Unmarshal(data, &list); err != nil {
		return nil, err
	}
	rules := map[string]rule{}
	for _, r := range list {
		switch r.Kind {
		case "container", "declared", "private", "disposable":
		default:
			return nil, fmt.Errorf("invalid classification %q", r.Kind)
		}
		if strings.TrimSpace(r.Source) == "" || len(r.Paths) == 0 {
			return nil, errors.New("empty policy entry")
		}
		for _, p := range r.Paths {
			if p == "." || !fs.ValidPath(p) || rules[p].Kind != "" {
				return nil, fmt.Errorf("invalid or duplicate path %q", p)
			}
			rules[p] = r
		}
	}
	return rules, nil
}

func within(root, path string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, "../")
}

var unescapeMount = strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, "\\")

func readMounts(reader io.Reader, home string) ([]string, error) {
	var mounts []string
	scan := bufio.NewScanner(reader)
	scan.Buffer(make([]byte, 4096), 1024*1024)
	for scan.Scan() {
		fields := strings.Fields(scan.Text())
		if len(fields) < 10 {
			return nil, errors.New("malformed mountinfo")
		}
		p := unescapeMount.Replace(fields[4])
		if p != home && within(home, p) {
			mounts = append(mounts, p)
		}
	}
	return mounts, scan.Err()
}

func processPaths(home string) ([]string, bool) {
	var paths []string
	partial := false
	procs, err := os.ReadDir("/proc")
	if err != nil {
		return nil, true
	}
	for _, p := range procs {
		pid, err := strconv.Atoi(p.Name())
		if err != nil || pid == os.Getpid() {
			continue
		}
		base := filepath.Join("/proc", p.Name())
		info, err := os.Stat(base)
		if err != nil {
			partial = partial || !errors.Is(err, fs.ErrNotExist)
			continue
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || stat.Uid != uint32(os.Getuid()) {
			continue
		}
		links := []string{"cwd", "exe"}
		entries, err := os.ReadDir(filepath.Join(base, "fd"))
		partial = partial || (err != nil && !errors.Is(err, fs.ErrNotExist))
		for _, fd := range entries {
			links = append(links, filepath.Join("fd", fd.Name()))
		}
		for _, link := range links {
			target, err := os.Readlink(filepath.Join(base, link))
			if err != nil {
				partial = partial || !errors.Is(err, fs.ErrNotExist)
				continue
			}
			target = strings.TrimSuffix(target, " (deleted)")
			if target != home && filepath.IsAbs(target) && within(home, target) {
				paths = append(paths, target)
			}
		}
	}
	return paths, partial
}

func inventory(root *os.Root, rules map[string]rule, mounts, active []string) ([]row, error) {
	rows := []row{}
	var visit func(string) error
	visit = func(dir string) error {
		folder, err := root.OpenFile(dir, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
		if err != nil {
			return err
		}
		files, err := folder.ReadDir(-1)
		folder.Close()
		if err != nil {
			return err
		}
		slices.SortFunc(files, func(a, b os.DirEntry) int { return strings.Compare(a.Name(), b.Name()) })
		for _, entry := range files {
			p := filepath.Join(dir, entry.Name())
			abs := filepath.Join(root.Name(), p)
			r := rules[p]
			result := row{Path: p, Kind: r.Kind, Source: r.Source}
			if result.Kind == "" {
				result.Kind = "unknown"
			}
			mountBoundary := false
			for _, mount := range mounts {
				if within(abs, mount) {
					result.Observed = "mount"
					if abs == mount {
						mountBoundary = true
						break
					}
				}
			}
			if result.Observed == "" {
				for _, target := range active {
					if within(abs, target) {
						result.Observed = "open-process-path"
						break
					}
				}
			}
			if r.Kind == "container" && (!entry.IsDir() || mountBoundary) {
				result.Kind = "unknown"
				result.Source = ""
			}
			rows = append(rows, result)
			if result.Kind == "container" {
				if err := visit(p); err != nil {
					return err
				}
			}
		}
		return nil
	}
	err := visit(".")
	return rows, err
}

func Run(args []string, stdout, stderr io.Writer) int {
	flags := flag.NewFlagSet("home-audit", flag.ContinueOnError)
	flags.SetOutput(stderr)
	defaultHome, _ := paths.Home()
	home := flags.String("home", defaultHome, "OCI home to inspect")
	defaultPolicy, _ := paths.ConfigDir("mise/oci/disk-tidy/home-policy.json")
	policy := flags.String("policy", defaultPolicy, "trusted dotfiles policy file")
	if err := flags.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return 0
		}
		return 2
	}
	if flags.NArg() != 0 || !filepath.IsAbs(*home) || *home == "/" || runtime.GOOS != "linux" {
		fmt.Fprintln(stderr, "home-audit: requires a Linux host and absolute non-root home path")
		return 2
	}
	realHome, err := filepath.EvalSymlinks(*home)
	if err != nil || realHome == "/" {
		fmt.Fprintln(stderr, "home-audit: invalid home")
		return 2
	}
	rules, err := readPolicy(*policy)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	root, err := os.OpenRoot(realHome)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	defer root.Close()
	table, err := os.Open("/proc/self/mountinfo")
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	mounts, err := readMounts(table, realHome)
	table.Close()
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	active, partial := processPaths(realHome)
	if partial {
		fmt.Fprintln(stderr, "home-audit: process observation incomplete; absence does not prove inactivity")
	}
	rows, err := inventory(root, rules, mounts, active)
	if err != nil {
		fmt.Fprintln(stderr, err)
		return 2
	}
	status := 0
	enc := json.NewEncoder(stdout)
	for _, r := range rows {
		if r.Kind == "unknown" {
			status = 1
		}
		if err := enc.Encode(r); err != nil {
			fmt.Fprintln(stderr, err)
			return 2
		}
	}
	return status
}

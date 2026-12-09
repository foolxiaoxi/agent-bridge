package collaboration

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
)

type NativeSession struct {
	Provider, ID, Directory, Title string
	Updated                        int64
	Archived                       bool
}

type NativeCatalog struct {
	Sessions []NativeSession
	Issues   []string
}

// ScanNativeHistory works on known session stores of the current OS user.
// It never starts a model or walks general source directories.
func ScanNativeHistory(ctx context.Context) (NativeCatalog, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return NativeCatalog{}, err
	}
	return scanNativeHistory(ctx, home), ctx.Err()
}

func scanNativeHistory(ctx context.Context, home string) NativeCatalog {
	claudeHome := envPath("CLAUDE_CONFIG_DIR", filepath.Join(home, ".claude"))
	codexHome := envPath("CODEX_SQLITE_HOME", envPath("CODEX_HOME", filepath.Join(home, ".codex")))
	opencodeHome := filepath.Join(envPath("XDG_DATA_HOME", filepath.Join(home, ".local", "share")), "opencode")
	var catalog NativeCatalog
	seen := make(map[string]bool)
	consume := func(provider string, read func() ([]NativeSession, error)) {
		if ctx.Err() != nil {
			return
		}
		sessions, err := read()
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			catalog.Issues = append(catalog.Issues, provider+": "+err.Error())
		}
		for _, entry := range sessions {
			entry.Provider = provider
			entry.Directory = cleanHistoryDir(entry.Directory)
			key := provider + ":" + entry.ID
			if entry.ID == "" || !filepath.IsAbs(entry.Directory) || seen[key] {
				continue
			}
			seen[key] = true
			catalog.Sessions = append(catalog.Sessions, entry)
		}
	}
	consume(codex, func() ([]NativeSession, error) {
		return scanIndex(ctx, codexHome, "state_*.sqlite", `SELECT id,cwd,COALESCE(NULLIF(name,''),NULLIF(title,''),preview,''),updated_at*1000,archived
			FROM threads WHERE source IN ('cli','vscode','exec','appServer') AND COALESCE(attached_thread_parent_id,'')='' AND COALESCE(thread_source,'') IN ('','user')
			AND COALESCE(creator_account_id,'')='' AND COALESCE(creator_user_id,'')=''`)
	})
	consume(claude, func() ([]NativeSession, error) { return scanClaude(ctx, claudeHome) })
	consume("opencode", func() ([]NativeSession, error) {
		return scanIndex(ctx, opencodeHome, "opencode.db", `SELECT id,directory,COALESCE(title,''),time_updated,COALESCE(time_archived,0)>0 FROM session WHERE parent_id IS NULL`)
	})
	consume("gemini", func() ([]NativeSession, error) { return scanGemini(ctx, filepath.Join(home, ".gemini")) })
	consume("pi", func() ([]NativeSession, error) {
		return scanPi(ctx, filepath.Join(envPath("PI_CODING_AGENT_DIR", filepath.Join(home, ".pi", "agent")), "sessions"))
	})
	sort.Slice(catalog.Sessions, func(i, j int) bool {
		x, y := catalog.Sessions[i], catalog.Sessions[j]
		if x.Updated == y.Updated {
			return x.Provider+":"+x.ID < y.Provider+":"+y.ID
		}
		return x.Updated > y.Updated
	})
	return catalog
}

func envPath(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func cleanHistoryDir(raw string) string {
	if raw == "" {
		return ""
	}
	if runtime.GOOS == "windows" {
		raw = strings.ReplaceAll(raw, "/", `\`)
		if strings.HasPrefix(strings.ToLower(raw), `\\?\unc\`) {
			raw = `\\` + raw[len(`\\?\unc\`):]
		} else {
			raw = strings.TrimPrefix(raw, `\\?\`)
		}
	}
	return filepath.Clean(raw)
}

func withinRoots(directory string, roots []string) bool {
	candidate := cleanHistoryDir(directory)
	if !filepath.IsAbs(candidate) {
		return false
	}
	for _, root := range roots {
		if candidate == cleanHistoryDir(root) || (runtime.GOOS == "windows" && strings.EqualFold(candidate, cleanHistoryDir(root))) {
			info, err := os.Stat(candidate)
			return err == nil && info.IsDir()
		}
	}
	canonical, err := filepath.EvalSymlinks(candidate)
	if err != nil || !filepath.IsAbs(canonical) {
		return false
	}
	for _, root := range roots {
		root, err := filepath.EvalSymlinks(root)
		if err != nil {
			continue
		}
		rel, err := filepath.Rel(root, canonical)
		if err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
			return true
		}
	}
	return false
}

func scanIndex(ctx context.Context, directory, pattern, query string) ([]NativeSession, error) {
	files, err := filepath.Glob(filepath.Join(directory, pattern))
	if err != nil || len(files) == 0 {
		return nil, err
	}
	// Codex versions are numeric; newest store first without assuming the current schema number.
	sort.Slice(files, func(i, j int) bool {
		if len(files[i]) == len(files[j]) {
			return files[i] > files[j]
		}
		return len(files[i]) > len(files[j])
	})
	db, err := openReadIndex(files[0])
	if err != nil {
		return nil, err
	}
	defer db.Close()
	rows, err := db.QueryContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []NativeSession
	for rows.Next() {
		var entry NativeSession
		if err := rows.Scan(&entry.ID, &entry.Directory, &entry.Title, &entry.Updated, &entry.Archived); err != nil {
			return result, err
		}
		result = append(result, entry)
	}
	return result, rows.Err()
}

func openReadIndex(path string) (*sql.DB, error) {
	dbPath := filepath.ToSlash(path)
	if runtime.GOOS == "windows" && !strings.HasPrefix(dbPath, "/") {
		dbPath = "/" + dbPath
	}
	uri := url.URL{Scheme: "file", Path: dbPath, RawQuery: "mode=ro"}
	return sql.Open("sqlite", uri.String())
}

func scanPi(ctx context.Context, root string) ([]NativeSession, error) {
	var result []NativeSession
	err := filepath.WalkDir(root, func(path string, file fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if !file.Type().IsRegular() || !strings.HasSuffix(file.Name(), ".jsonl") {
			return nil
		}
		var header struct{ Type, ID, Cwd string }
		if err := readJSONLines(ctx, path, func(line []byte) bool { _ = json.Unmarshal(line, &header); return false }); err != nil {
			return err
		}
		if header.Type == "session" && header.ID != "" && header.Cwd != "" {
			if stat, err := file.Info(); err == nil {
				result = append(result, NativeSession{ID: header.ID, Directory: header.Cwd, Updated: stat.ModTime().UnixMilli(), Title: "Pi 会话"})
			}
		}
		return nil
	})
	return result, err
}

func scanClaude(ctx context.Context, home string) ([]NativeSession, error) {
	byID := make(map[string]NativeSession)
	path := filepath.Join(home, "history.jsonl")
	historyErr := readJSONLines(ctx, path, func(line []byte) bool {
		var item struct {
			ID        string `json:"sessionId"`
			Directory string `json:"project"`
			Title     string `json:"display"`
			Timestamp int64  `json:"timestamp"`
		}
		if json.Unmarshal(line, &item) != nil || item.ID == "" || item.Directory == "" {
			return true
		}
		previous, found := byID[item.ID]
		if !found {
			previous = NativeSession{ID: item.ID, Directory: item.Directory, Title: item.Title}
		}
		if item.Timestamp > previous.Updated {
			previous.Updated = item.Timestamp
		}
		byID[item.ID] = previous
		return true
	})
	root := filepath.Join(home, "projects")
	projects, projectsErr := os.ReadDir(root)
	var readErrors []error
	for _, err := range []error{historyErr, projectsErr} {
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			readErrors = append(readErrors, err)
		}
	}
	for _, project := range projects {
		if ctx.Err() != nil {
			break
		}
		if !project.IsDir() {
			continue
		}
		dir := filepath.Join(root, project.Name())
		files, err := os.ReadDir(dir)
		if err != nil {
			readErrors = append(readErrors, err)
			continue
		}
		for _, file := range files {
			if !file.Type().IsRegular() || !strings.HasSuffix(file.Name(), ".jsonl") {
				continue
			}
			id := strings.TrimSuffix(file.Name(), ".jsonl")
			if _, found := byID[id]; found {
				continue
			}
			entry := NativeSession{ID: id}
			err := readJSONLines(ctx, filepath.Join(dir, file.Name()), func(line []byte) bool {
				var item struct {
					Directory string `json:"cwd"`
					Type      string `json:"type"`
					Message   struct {
						Content json.RawMessage `json:"content"`
					} `json:"message"`
				}
				if json.Unmarshal(line, &item) != nil || item.Directory == "" || item.Type != "user" {
					return true
				}
				entry.Directory = item.Directory
				_ = json.Unmarshal(item.Message.Content, &entry.Title)
				return false
			})
			if err != nil {
				readErrors = append(readErrors, err)
			}
			if entry.Directory == "" {
				continue
			}
			if stat, err := file.Info(); err == nil {
				entry.Updated = stat.ModTime().UnixMilli()
			}
			byID[id] = entry
		}
	}
	result := make([]NativeSession, 0, len(byID))
	for _, entry := range byID {
		result = append(result, entry)
	}
	return result, errors.Join(readErrors...)
}

func scanGemini(ctx context.Context, home string) ([]NativeSession, error) {
	data, err := os.ReadFile(filepath.Join(home, "projects.json"))
	if err != nil {
		return nil, err
	}
	var registry struct {
		Projects map[string]string `json:"projects"`
	}
	if err := json.Unmarshal(data, &registry); err != nil {
		return nil, err
	}
	var result []NativeSession
	for directory, slug := range registry.Projects {
		if ctx.Err() != nil {
			return result, ctx.Err()
		}
		if filepath.Base(slug) != slug || slug == "." || slug == ".." {
			continue
		}
		folder := filepath.Join(home, "tmp", slug, "chats")
		files, err := os.ReadDir(folder)
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return result, err
		}
		for _, file := range files {
			if !file.Type().IsRegular() || !strings.HasSuffix(file.Name(), ".json") {
				continue
			}
			data, err := os.ReadFile(filepath.Join(folder, file.Name()))
			if err != nil {
				return result, err
			}
			var chat struct {
				ID      string `json:"sessionId"`
				Summary string `json:"summary"`
			}
			if json.Unmarshal(data, &chat) != nil {
				continue
			}
			if stat, err := file.Info(); err == nil {
				result = append(result, NativeSession{ID: chat.ID, Directory: directory, Title: chat.Summary, Updated: stat.ModTime().UnixMilli()})
			}
		}
	}
	return result, nil
}

func readJSONLines(ctx context.Context, path string, visit func([]byte) bool) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 32*1024), 16*1024*1024)
	for scanner.Scan() {
		if err := ctx.Err(); err != nil {
			return err
		}
		if !visit(scanner.Bytes()) {
			break
		}
	}
	if err := scanner.Err(); err != nil {
		return fmt.Errorf("read session records: %w", err)
	}
	return nil
}

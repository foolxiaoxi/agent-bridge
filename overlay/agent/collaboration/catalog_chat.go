package collaboration

import (
	"context"
	"fmt"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/chenhg5/cc-connect/core"
)

func (s *session) catalogCommand(raw string) (bool, error) {
	command, tail, _ := strings.Cut(strings.TrimSpace(raw), " ")
	query := strings.TrimSpace(tail)
	switch command {
	case "代理":
		names := make([]string, 0, len(s.owner.workers))
		for name, worker := range s.owner.workers {
			names = append(names, name+" → "+worker.provider)
		}
		sort.Strings(names)
		compiled := core.ListRegisteredAgents()
		sort.Strings(compiled)
		return true, s.replyLocal("已配置的代理\n" + strings.Join(names, "\n") + "\n\n内置适配器\n" + strings.Join(compiled, ", "))
	case "项目", "历史", "恢复", "对话":
	default:
		return false, nil
	}
	ctx, cancel := context.WithTimeout(s.ctx, 20*time.Second)
	defer cancel()
	catalog, err := ScanNativeHistory(ctx)
	if err != nil {
		return true, err
	}
	roots := append(append([]string(nil), s.owner.historyRoots...), s.owner.GetWorkDir())
	allowed := make([]NativeSession, 0, len(catalog.Sessions))
	checked := make(map[string]bool)
	for _, entry := range catalog.Sessions {
		ok, done := checked[entry.Directory]
		if !done {
			ok = withinRoots(entry.Directory, roots)
			checked[entry.Directory] = ok
		}
		if ok {
			allowed = append(allowed, entry)
		}
	}
	if command == "恢复" {
		return true, s.importNative(query, allowed)
	}
	if command == "对话" {
		return true, s.nativeConversation(ctx, query, allowed)
	}
	page, keyword := catalogPage(query)
	var rows []string
	needle := strings.ToLower(keyword)
	if command == "历史" {
		for _, entry := range allowed {
			if !strings.Contains(strings.ToLower(entry.Provider+" "+entry.Title+" "+entry.Directory), needle) {
				continue
			}
			status := ""
			if entry.Archived {
				status = " · 已归档"
			}
			rows = append(rows, fmt.Sprintf("%s · %s%s · %s\n%s\n`%s:%s`", agentLabel(entry.Provider), time.UnixMilli(entry.Updated).Local().Format("2006-01-02"), status, filepath.Base(entry.Directory), trimRunes(entry.Title, 70), entry.Provider, entry.ID))
		}
	} else {
		counts := make(map[string]int)
		var directories []string
		for _, entry := range allowed {
			if !strings.Contains(strings.ToLower(entry.Directory), needle) {
				continue
			}
			if counts[entry.Directory] == 0 {
				directories = append(directories, entry.Directory)
			}
			counts[entry.Directory]++
		}
		for _, directory := range directories {
			rows = append(rows, fmt.Sprintf("%s · %d 条会话", directory, counts[directory]))
		}
	}
	return true, s.replyLocal(renderCatalogPage(command, keyword, page, rows, len(catalog.Issues)))
}

func catalogPage(query string) (int, string) {
	first, tail, _ := strings.Cut(query, " ")
	if number, err := strconv.Atoi(first); err == nil && number > 0 && number <= 10000 {
		return number, strings.TrimSpace(tail)
	}
	return 1, query
}

func renderCatalogPage(command, keyword string, page int, rows []string, incomplete int) string {
	start := min((page-1)*timelinePageSize, len(rows))
	end := min(start+timelinePageSize, len(rows))
	var result strings.Builder
	fmt.Fprintf(&result, "%s第 %d 页 · 共 %d 项", command, page, len(rows))
	for _, line := range rows[start:end] {
		result.WriteString("\n\n" + line)
	}
	if end < len(rows) {
		fmt.Fprintf(&result, "\n\n下一页：%s %d %s", command, page+1, keyword)
	}
	if incomplete > 0 {
		fmt.Fprintf(&result, "\n\n有 %d 个历史来源读取失败，请检查本机 inventory。", incomplete)
	}
	return result.String()
}

func (s *session) importNative(query string, allowed []NativeSession) error {
	if len(s.task.native) > 0 || s.task.lastAnswer != "" {
		return fmt.Errorf("请先用 /new 新建协作任务，再恢复原生会话")
	}
	match, err := findNative(query, allowed)
	if err != nil {
		return err
	}
	worker := s.owner.workerFor(match.Provider)
	if worker == "" {
		return fmt.Errorf("历史可查看。请先配置 %s 执行适配器才能续接", agentLabel(match.Provider))
	}
	if err := s.owner.attachNative(s.task.id, worker, *match); err != nil {
		return err
	}
	s.task.directory = match.Directory
	s.task.selected = worker
	s.task.native[worker] = match.ID
	return s.replyLocal(fmt.Sprintf("已绑定 %s 旧会话\n%s\n%s\n下一条消息将尝试用原生代理续接。", agentLabel(worker), match.Directory, trimRunes(match.Title, 100)))
}

func findNative(query string, allowed []NativeSession) (*NativeSession, error) {
	provider, id, ok := strings.Cut(query, ":")
	if !ok || id == "" {
		return nil, fmt.Errorf("请从「历史」复制完整的代理名和会话编号")
	}
	for i := range allowed {
		if allowed[i].Provider == provider && allowed[i].ID == id {
			return &allowed[i], nil
		}
	}
	return nil, fmt.Errorf("找不到该会话，或项目不在已授权目录中")
}

func (a *Agent) workerFor(provider string) string {
	adapter := provider
	if provider == claude {
		adapter = "claudecode"
	}
	chosen := ""
	for name, config := range a.workers {
		if config.provider == adapter && (chosen == "" || name == provider || (chosen != provider && name < chosen)) {
			chosen = name
		}
	}
	return chosen
}

func (s *session) nativeConversation(ctx context.Context, query string, allowed []NativeSession) error {
	page, id := catalogPage(query)
	if page > 20 {
		return fmt.Errorf("原生对话目前最多查看最近 100 条")
	}
	match, err := findNative(id, allowed)
	if err != nil {
		return err
	}
	items, err := s.owner.readNativeMessages(ctx, *match, page*timelinePageSize+1)
	if err != nil {
		return err
	}
	var rows []string
	for _, item := range items {
		role := "你"
		if item.Role == "assistant" {
			role = agentLabel(match.Provider)
		}
		rows = append(rows, fmt.Sprintf("%s · %s\n%s", item.Timestamp.Local().Format("01-02 15:04"), role, trimRunes(item.Content, 440)))
	}
	start := min((page-1)*timelinePageSize, len(rows))
	end := min(start+timelinePageSize, len(rows))
	result := fmt.Sprintf("原生对话第 %d 页", page)
	if end == start {
		result += "\n本页没有文本消息。"
	}
	if start < end {
		result += "\n\n" + strings.Join(rows[start:end], "\n\n")
	}
	if end < len(rows) && page < 20 {
		result += fmt.Sprintf("\n\n下一页：对话 %d %s", page+1, id)
	}
	return s.replyLocal(result)
}

func (s *session) replyLocal(text string) error {
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		s.publish(core.Event{Type: core.EventResult, Content: text, SessionID: s.task.id, Done: true})
	}()
	return nil
}

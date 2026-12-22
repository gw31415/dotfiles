package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
)

func skillRPC(ctx context.Context, method string, p json.RawMessage) (json.RawMessage, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	dir := filepath.Join(home, ".config/mise/oci/mcp-usage")
	cmd := exec.CommandContext(ctx, filepath.Join(home, ".local/share/mise/shims/node"), "rpc.mjs", method)
	cmd.Dir = dir
	cmd.Stdin = bytes.NewReader(p)
	out, err := cmd.Output()
	if err != nil || !json.Valid(out) {
		return nil, errors.New("skill or decision unavailable")
	}
	return out, nil
}
func skillTools() []tool {
	state := prop("string", "短い匿名の作業要約。秘密・個人情報・ソースコード禁止")
	consent := prop("boolean", "TypeSafeへの送信が許可された要約のみtrue")
	uri := schema([]string{"uri"}, map[string]any{"uri": prop("string", "skills_list が返すファイルURI")})
	tools := []tool{
		{name: "skills_list", description: "OCIのスキル一覧と付属ファイルを取得", schema: schema(nil, map[string]any{})},
		{name: "skills_read", description: "スキル本文を取得", schema: uri},
		{name: "skills_read_resource", description: "スキルの付属資料を取得", schema: uri},
		{name: "skills_resolve", description: "実装、Git、運用、調査、デザイン、執筆などの作業前と範囲変更時に適用スキルを取得。候補も確認する", schema: schema([]string{"state"}, map[string]any{"state": state, "allowTypeSafe": consent, "required": map[string]any{"type": "array", "items": prop("string", "必須スキル名")}})},
		{name: "typesafe_decide", description: "TypeSafe Jev 判断専用AI。分類・採点・確率判断。questions は名前ごとに type(choice/score/noul), instructions, 必要なら criteria を指定", schema: schema([]string{"state", "questions", "allowTypeSafe"}, map[string]any{"state": state, "allowTypeSafe": consent, "questions": prop("object", "Jev questions")})},
	}
	for i := range tools {
		name := tools[i].name
		tools[i].run = func(ctx context.Context, a args) ([]content, error) {
			p, err := json.Marshal(a)
			if err != nil {
				return nil, err
			}
			out, err := skillRPC(ctx, name, p)
			if err != nil {
				return nil, err
			}
			return text(string(out)), nil
		}
	}
	return tools
}

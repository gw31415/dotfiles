package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"time"
)

// 送信先も操作も固定する。relay の tailnet 側には Mac の操作権を加えない。
func skydiveTools(socket string) []tool {
	if socket == "" {
		return nil
	}
	client := &http.Client{
		Timeout:       43 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{Timeout: 2 * time.Second}).DialContext(ctx, "unix", socket)
			},
			IdleConnTimeout: time.Minute,
		},
	}
	return skydiveBindings(client)
}

func skydiveBindings(client *http.Client) []tool {
	bind := func(name, description string, s map[string]any) tool {
		s["additionalProperties"] = false
		return tool{name: name, description: description, schema: s, run: func(ctx context.Context, a args) ([]content, error) {
			raw, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "method": "tools/call", "id": 1, "params": map[string]any{"name": name, "arguments": a}})
			if err != nil || len(raw) > 64<<10 {
				return nil, errors.New("Skydive への入力を確認してください")
			}
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://localhost/mcp", bytes.NewReader(raw))
			if err != nil {
				return nil, errors.New("Skydive 呼び出しを準備できません")
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Accept", "application/json, text/event-stream")
			res, err := client.Do(req)
			if err != nil {
				return nil, errors.New("Skydive の応答なし。再送せず、元の request_id で skydive_status と対象の状態を確認してください")
			}
			defer res.Body.Close()
			var envelope struct {
				ID     int `json:"id"`
				Result struct {
					Content []struct {
						Type string `json:"type"`
						Text string `json:"text"`
					} `json:"content"`
					IsError bool `json:"isError"`
				} `json:"result"`
			}
			b, err := io.ReadAll(io.LimitReader(res.Body, 8193))
			if err != nil || res.StatusCode != 200 || len(b) > 8192 || json.Unmarshal(b, &envelope) != nil || envelope.ID != 1 || len(envelope.Result.Content) != 1 || envelope.Result.Content[0].Type != "text" {
				return nil, errors.New("Skydive の入力かローカル接続を確認してください")
			}
			msg := envelope.Result.Content[0].Text
			if envelope.Result.IsError {
				return nil, skydiveFailure{msg}
			}
			return text(msg), nil
		}}
	}
	return []tool{
		bind("skydive_send", "本人が依頼した操作をMacのSkydiveに入力します。依頼ごとに一意のrequest_idを指定し、同じ作業への追記時のみcontinue_fromに直前のIDを指定します。結果不明なら再送しません。送信は完了ではありません。既定30秒、最大120秒、継続を含め合計300秒までです。", schema([]string{"request_id", "message"}, map[string]any{
			"request_id":       map[string]any{"type": "string", "pattern": "^[A-Za-z0-9_-]{1,64}$"},
			"continue_from":    map[string]any{"type": "string", "pattern": "^[A-Za-z0-9_-]{1,64}$", "description": "同じ作業への追記だけに、直前の依頼IDを指定します。実行中の作業の方向が変わります。"},
			"expect_frontmost": map[string]any{"type": "string", "pattern": `^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$`, "maxLength": 255, "description": "前面がこのアプリに変わったことだけを確認する場合のバンドルID"},
			"message":          map[string]any{"type": "string", "minLength": 1, "maxLength": 8192, "description": "Skydiveに伝える指示（UTF-8で8192バイトまで）"},
			"seconds":          map[string]any{"type": "integer", "minimum": 5, "maximum": 120, "default": 30},
		})),
		bind("skydive_status", "Macを起こさず、利用時間も延ばさずに状態を確認します。request_idがあれば送信状況と確認できた変化を返します。タスクの成否は別途確認してください。", schema(nil, map[string]any{"request_id": map[string]any{"type": "string", "pattern": "^[A-Za-z0-9_-]{1,64}$"}})),
		bind("skydive_stop", "現在のrequest_idに対応するSkydiveを作業後すぐに終了します。別の依頼や手動起動したアプリは止めません。", schema([]string{"request_id"}, map[string]any{"request_id": map[string]any{"type": "string", "pattern": "^[A-Za-z0-9_-]{1,64}$"}})),
	}
}

// 通常のエラーログに上流の応答本文を含めない。
type skydiveFailure struct{ message string }

func (e skydiveFailure) Error() string { return e.message }

package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"
)

// 収集器の出力のみを読み、認証情報や任意のファイルにはアクセスしない。
func openUsageTool() tool {
	return tool{name: "openusage", description: "OpenUsage の契約別の残量、リセット時刻、リセット券期限、費用と使用量を読む。15分間隔。stale は古い値。購入・消費操作なし。",
		schema: schema(nil, map[string]any{}), run: func(_ context.Context, a args) ([]content, error) {
			if len(a) != 0 {
				return nil, errors.New("no arguments accepted")
			}
			home, err := os.UserHomeDir()
			if err != nil {
				return nil, err
			}
			data, err := os.ReadFile(filepath.Join(home, ".local/state/openusage/snapshot.json"))
			if err != nil || len(data) > 65536 {
				return nil, errors.New("OpenUsage snapshot unavailable")
			}
			var report struct {
				AsOf  time.Time       `json:"asOf"`
				Plans json.RawMessage `json:"plans"`
				Stale bool            `json:"stale"`
			}
			if json.Unmarshal(data, &report) != nil || report.AsOf.IsZero() || len(report.Plans) == 0 {
				return nil, errors.New("invalid snapshot")
			}
			report.Stale = time.Since(report.AsOf) > 30*time.Minute
			out, err := json.Marshal(report)
			return text(string(out)), err
		}}
}

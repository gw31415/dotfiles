package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
)

type skyTransport func(*http.Request) (*http.Response, error)

func (t skyTransport) RoundTrip(r *http.Request) (*http.Response, error) { return t(r) }

func TestSkydive(t *testing.T) {
	if len(skydiveTools("")) != 0 {
		t.Fatal("設定なしで表示された")
	}
	calls := 0
	client := &http.Client{Transport: skyTransport(func(req *http.Request) (*http.Response, error) {
		calls++
		if req.URL.String() != "http://localhost/mcp" || req.Header.Get("Authorization") != "" || req.Header.Get("Cf-Access-Jwt-Assertion") != "" {
			t.Fatal("宛先または転送ヘッダが想定外")
		}
		var body struct {
			Method string
			Params struct {
				Name      string
				Arguments args
			}
		}
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if body.Method != "tools/call" || body.Params.Name != "skydive_send" || body.Params.Arguments.str("message") != "sample text" {
			t.Fatal("要求が一致しない")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"id":1,"result":{"content":[{"type":"text","text":"submitted"}]}}`))}, nil
	})}
	ts := skydiveBindings(client)
	if len(ts) != 3 || ts[1].name != "skydive_status" || ts[2].name != "skydive_stop" || calls != 0 {
		t.Fatal("一覧取得はMacへの通信不要")
	}
	c, err := ts[0].run(context.Background(), args{"message": "sample text", "request_id": "one"})
	if err != nil || len(c) != 1 || c[0]["text"] != "submitted" || calls != 1 {
		t.Fatal("再送・変換エラー")
	}
}

func TestSkydiveRejectsUntrustedReply(t *testing.T) {
	for _, reply := range []string{"not JSON", `{"error":{"message":"unexpected"}}`, `{"id":1,"result":{"isError":true,"content":[{"type":"text","text":"private diagnostic"}]}}`} {
		client := &http.Client{Transport: skyTransport(func(*http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(reply))}, nil
		})}
		_, err := skydiveBindings(client)[1].run(context.Background(), args{})
		if err == nil || strings.Contains(fmt.Sprint(errOrOK(err)), "private diagnostic") {
			t.Fatal("応答本文がログに残った")
		}
	}
	if errOrOK(errors.New("diagnostic")) == nil {
		t.Fatal("既存のログを壊した")
	}
}

package main

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"testing"
	"time"
)

func signJWT(t *testing.T, key *rsa.PrivateKey, claims map[string]any) string {
	enc := func(v any) string {
		b, _ := json.Marshal(v)
		return base64.RawURLEncoding.EncodeToString(b)
	}
	head := enc(map[string]string{"alg": "RS256", "kid": "k1"}) + "." + enc(claims)
	sum := sha256.Sum256([]byte(head))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, sum[:])
	if err != nil {
		t.Fatal(err)
	}
	return head + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func TestAccessVerifier(t *testing.T) {
	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	other, _ := rsa.GenerateKey(rand.Reader, 2048)
	v := newAccessVerifier("team.cloudflareaccess.com", "aud1")
	v.keys, v.fetched = map[string]*rsa.PublicKey{"k1": &key.PublicKey}, time.Now()
	exp := time.Now().Add(time.Hour).Unix()
	good := map[string]any{"aud": []string{"aud1"}, "iss": "https://team.cloudflareaccess.com", "exp": exp, "email": "a@example.com"}
	if who, err := v.verify(signJWT(t, key, good)); err != nil || who != "a@example.com" {
		t.Fatalf("good token: %q %v", who, err)
	}
	for name, tok := range map[string]string{
		"other key": signJWT(t, other, good),
		"other aud": signJWT(t, key, map[string]any{"aud": "aud2", "iss": good["iss"], "exp": exp}),
		"expired":   signJWT(t, key, map[string]any{"aud": "aud1", "iss": good["iss"], "exp": time.Now().Add(-time.Minute).Unix()}),
		"other iss": signJWT(t, key, map[string]any{"aud": "aud1", "iss": "https://evil.cloudflareaccess.com", "exp": exp}),
		"empty":     "",
	} {
		if _, err := v.verify(tok); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

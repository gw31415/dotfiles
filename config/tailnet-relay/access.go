package main

import (
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
)

// accessVerifier checks the JWT that Cloudflare Access puts on every request
// it lets through (Cf-Access-Jwt-Assertion), so the local entrance only
// answers requests that came through the Access application in front of it.
type accessVerifier struct {
	team, aud string // team domain (x.cloudflareaccess.com) and the application's AUD tag
	client    *http.Client

	mu      sync.Mutex
	keys    map[string]*rsa.PublicKey
	fetched time.Time
}

func newAccessVerifier(team, aud string) *accessVerifier {
	return &accessVerifier{team: strings.TrimPrefix(team, "https://"), aud: aud, client: &http.Client{Timeout: 10 * time.Second}}
}

func (v *accessVerifier) key(kid string) (*rsa.PublicKey, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if k, ok := v.keys[kid]; ok && time.Since(v.fetched) < 24*time.Hour {
		return k, nil
	}
	if time.Since(v.fetched) < 30*time.Second {
		return nil, fmt.Errorf("unknown key %q", kid)
	}
	resp, err := v.client.Get("https://" + v.team + "/cdn-cgi/access/certs")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	var set struct {
		Keys []struct{ Kid, Kty, N, E string } `json:"keys"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&set); err != nil {
		return nil, fmt.Errorf("access certs: %w", err)
	}
	keys := map[string]*rsa.PublicKey{}
	for _, k := range set.Keys {
		if k.Kty != "RSA" {
			continue
		}
		n, err1 := base64.RawURLEncoding.DecodeString(k.N)
		e, err2 := base64.RawURLEncoding.DecodeString(k.E)
		if err1 != nil || err2 != nil {
			continue
		}
		keys[k.Kid] = &rsa.PublicKey{N: new(big.Int).SetBytes(n), E: int(new(big.Int).SetBytes(e).Int64())}
	}
	v.keys, v.fetched = keys, time.Now()
	if k, ok := keys[kid]; ok {
		return k, nil
	}
	return nil, fmt.Errorf("unknown key %q", kid)
}

// verify returns the identity in a valid token (email, or the service
// token's common name).
func (v *accessVerifier) verify(token string) (string, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return "", errors.New("no Access token")
	}
	var hdr struct{ Alg, Kid string }
	var claims struct {
		Aud        any     `json:"aud"`
		Iss        string  `json:"iss"`
		Exp        float64 `json:"exp"`
		Nbf        float64 `json:"nbf"`
		Email      string  `json:"email"`
		CommonName string  `json:"common_name"`
	}
	for i, dst := range []any{&hdr, &claims} {
		b, err := base64.RawURLEncoding.DecodeString(parts[i])
		if err != nil || json.Unmarshal(b, dst) != nil {
			return "", errors.New("malformed Access token")
		}
	}
	if hdr.Alg != "RS256" {
		return "", fmt.Errorf("unexpected alg %q", hdr.Alg)
	}
	key, err := v.key(hdr.Kid)
	if err != nil {
		return "", err
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return "", errors.New("malformed signature")
	}
	sum := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(key, crypto.SHA256, sum[:], sig); err != nil {
		return "", errors.New("bad signature")
	}
	now := float64(time.Now().Unix())
	if claims.Exp < now || claims.Nbf > now+60 {
		return "", errors.New("expired Access token")
	}
	if claims.Iss != "https://"+v.team {
		return "", fmt.Errorf("unexpected issuer %q", claims.Iss)
	}
	var auds []string
	switch a := claims.Aud.(type) {
	case string:
		auds = []string{a}
	case []any:
		for _, x := range a {
			if s, ok := x.(string); ok {
				auds = append(auds, s)
			}
		}
	}
	if !slices.Contains(auds, v.aud) {
		return "", errors.New("token is for another Access application")
	}
	if claims.Email != "" {
		return claims.Email, nil
	}
	return claims.CommonName, nil
}

func (v *accessVerifier) authorize(r *http.Request) (string, bool) {
	who, err := v.verify(r.Header.Get("Cf-Access-Jwt-Assertion"))
	if err != nil {
		return "access: " + err.Error(), false
	}
	return "access:" + who, true
}

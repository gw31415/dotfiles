//go:build linux

package agentledger

import (
	"database/sql"
	"errors"
	_ "modernc.org/sqlite"
	"net/url"
	"path/filepath"
)

const schema = `
CREATE TABLE IF NOT EXISTS job (
 id TEXT PRIMARY KEY, base TEXT NOT NULL, initial_checkpoint TEXT NOT NULL,
 checkpoint TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
 attempt INTEGER NOT NULL DEFAULT 0, owner INTEGER, until INTEGER, revision TEXT
);
CREATE TABLE IF NOT EXISTS verdict (
 event TEXT PRIMARY KEY, job TEXT NOT NULL, attempt INTEGER NOT NULL,
 revision TEXT NOT NULL, result TEXT NOT NULL
);`
const selectJob = "SELECT id,base,initial_checkpoint,checkpoint,state,attempt,owner,until,revision FROM job"

type jobRow struct {
	ID                string  `json:"id"`
	Base              string  `json:"base"`
	InitialCheckpoint string  `json:"initial_checkpoint"`
	Checkpoint        string  `json:"checkpoint"`
	State             string  `json:"state"`
	Attempt           int64   `json:"attempt"`
	Owner             *int64  `json:"owner"`
	Until             *int64  `json:"until"`
	Revision          *string `json:"revision"`
}

func scanJob(s interface{ Scan(...any) error }) (j jobRow, err error) {
	err = s.Scan(&j.ID, &j.Base, &j.InitialCheckpoint, &j.Checkpoint, &j.State, &j.Attempt, &j.Owner, &j.Until, &j.Revision)
	return j, err
}
func (j jobRow) expired(now int64) bool {
	return j.State == "running" && j.Until != nil && *j.Until <= now
}
func (j jobRow) view(now int64) jobRow {
	if j.expired(now) {
		j.State = "expired"
	}
	return j
}
func (j jobRow) held(uid, attempt int64) bool {
	return j.Owner != nil && *j.Owner == uid && j.Attempt == attempt
}
func differs[T comparable](p *T, v T) bool { return p == nil || *p != v }

func openDB(path string) (*sql.DB, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	uri := (&url.URL{Scheme: "file", Path: path, RawQuery: "_txlock=immediate&_pragma=busy_timeout%282000%29"}).String()
	db, err := sql.Open("sqlite", uri)
	if err != nil {
		return nil, err
	}
	if _, err = db.Exec(schema); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

type ledger struct {
	db  *sql.DB
	ttl int64
}

func (l ledger) handle(role string, uid int64, r request, now int64) (any, error) {
	if err := r.validate(role); err != nil {
		return nil, err
	}
	// 読み出しと更新の間に別の書き手が割り込めないようロックしてから読む。
	tx, err := l.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	reply, err := l.apply(tx, uid, r, now)
	if err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return reply, nil
}

func (l ledger) apply(tx *sql.Tx, uid int64, r request, now int64) (any, error) {
	if r.op == "list" {
		rows, err := tx.Query(selectJob + " ORDER BY id LIMIT 32")
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		list := []jobRow{}
		for rows.Next() {
			j, err := scanJob(rows)
			if err != nil {
				return nil, err
			}
			list = append(list, j.view(now))
		}
		return map[string][]jobRow{"jobs": list}, rows.Err()
	}
	j, err := scanJob(tx.QueryRow(selectJob+" WHERE id=?", r.job))
	missing := errors.Is(err, sql.ErrNoRows)
	if err != nil && !missing {
		return nil, err
	}
	if missing && r.op != "register" {
		return nil, rejected("unknown job")
	}
	switch r.op {
	case "register":
		if !missing {
			if j.Base != r.base || j.InitialCheckpoint != r.checkpoint {
				return nil, rejected("job already exists")
			}
			return j.view(now), nil
		}
		var n int
		if err := tx.QueryRow("SELECT count(*) FROM job").Scan(&n); err != nil {
			return nil, err
		}
		if n >= 32 {
			return nil, rejected("pilot job limit")
		}
		_, err = tx.Exec("INSERT INTO job(id,base,initial_checkpoint,checkpoint) VALUES(?,?,?,?)", r.job, r.base, r.checkpoint, r.checkpoint)
	case "claim":
		expired := j.expired(now)
		if j.State == "running" && !expired && !differs(j.Owner, uid) {
			return j.view(now), nil
		}
		if j.State != "queued" && !expired {
			return nil, rejected("job not claimable")
		}
		_, err = tx.Exec("UPDATE job SET state='running',attempt=attempt+1,owner=?,until=?,revision=NULL WHERE id=?", uid, now+l.ttl, r.job)
	case "renew", "submit":
		if !j.held(uid, r.attempt) || j.State != "running" || j.Until == nil || j.expired(now) {
			if r.op == "submit" && (j.State == "review" || j.State == "done") && j.held(uid, r.attempt) && !differs(j.Revision, r.revision) && j.Checkpoint == r.checkpoint {
				return j.view(now), nil
			}
			return nil, rejected("lease not held")
		}
		if r.op == "renew" {
			_, err = tx.Exec("UPDATE job SET until=? WHERE id=?", now+l.ttl, r.job)
		} else {
			_, err = tx.Exec("UPDATE job SET state='review',until=NULL,revision=?,checkpoint=? WHERE id=?", r.revision, r.checkpoint, r.job)
		}
	case "verify":
		var job, rev, result string
		var attempt int64
		e := tx.QueryRow("SELECT job,attempt,revision,result FROM verdict WHERE event=?", r.event).Scan(&job, &attempt, &rev, &result)
		if e == nil {
			if job != r.job || attempt != r.attempt || rev != r.revision || result != r.result {
				return nil, rejected("conflicting replay")
			}
			return j.view(now), nil
		}
		if !errors.Is(e, sql.ErrNoRows) {
			return nil, e
		}
		if j.State != "review" || j.Attempt != r.attempt || differs(j.Revision, r.revision) {
			return nil, rejected("evidence does not match current candidate")
		}
		if _, err = tx.Exec("INSERT INTO verdict VALUES(?,?,?,?,?)", r.event, r.job, r.attempt, r.revision, r.result); err != nil {
			return nil, err
		}
		if r.result == "passed" {
			_, err = tx.Exec("UPDATE job SET state='done' WHERE id=?", r.job)
		} else {
			_, err = tx.Exec("UPDATE job SET state='queued',owner=NULL,until=NULL,revision=NULL WHERE id=?", r.job)
		}
	}
	if err != nil {
		return nil, err
	}
	j, err = scanJob(tx.QueryRow(selectJob+" WHERE id=?", r.job))
	return j.view(now), err
}

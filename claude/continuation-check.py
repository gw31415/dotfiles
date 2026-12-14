"""Check a private continuation declaration without contacting its execution targets."""

from datetime import datetime, timezone
import json
import os
import re
import stat
import sys
import unicodedata


MAX_BYTES = 256 * 1024
MAX_LANES = 256
LANE_ID = re.compile(r"[a-z][a-z0-9_-]{0,63}")
DATE_TIME = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}"
    r"(?:\.[0-9]{1,6})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])"
)
OPEN = ("owner", "checkpoint", "next")
FIELDS = {
    "running": OPEN + ("run_ref", "observed_at", "trigger"),
    "waiting": OPEN + ("trigger",),
    "blocked": OPEN + ("reason", "resume_when", "report_ref"),
    "done": ("outcome", "outcome_ref"),
    "cancelled": ("outcome", "outcome_ref"),
}


class Invalid(ValueError):
    pass


def read_declaration(path):
    if path == "-":
        return sys.stdin.buffer.read(MAX_BYTES + 1)
    # 開いた後に通常ファイルと照合し、FIFO の場合も待ち続けない。
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise Invalid("宣言には通常ファイルまたは標準入力を指定する")
        return stream.read(MAX_BYTES + 1)


def unique_object(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise Invalid("JSON のキーが重複している")
        obj[key] = value
    return obj


def reject_constant(_):
    raise Invalid("JSON に非有限の数値がある")


def require_fields(obj, required, path):
    if not isinstance(obj, dict):
        raise Invalid(f"{path}: オブジェクトが必要")
    missing = [field for field in required if field not in obj]
    if missing:
        raise Invalid(f"{path}: 必須項目がない ({', '.join(missing)})")
    if len(obj) != len(required):
        raise Invalid(f"{path}: 未定義の項目がある")


def recorded_text(value, path):
    # Hangul の埋め字と点字の空セルも、分類上は文字や記号になる。
    blank_glyphs = "\u115f\u1160\u2800\u3164\uffa0"
    if not isinstance(value, str) or not any(
        unicodedata.category(char)[0] in "LNPS" and char not in blank_glyphs
        for char in value
    ):
        raise Invalid(f"{path}: 表示できる文字・数字・記号を含める")


def timestamp(value, path):
    if isinstance(value, str) and DATE_TIME.fullmatch(value):
        try:
            return datetime.fromisoformat(value).astimezone(timezone.utc)
        except (ValueError, OverflowError):
            pass
    raise Invalid(f"{path}: 時差付きの日時が必要")


def check_trigger(trigger, path, now):
    kind = trigger.get("kind") if isinstance(trigger, dict) else None
    fields = ("kind", "receipt", "check_by")
    if kind == "event":
        fields += ("event",)
    elif kind != "once":
        raise Invalid(f"{path}.kind: event または once が必要")
    require_fields(trigger, fields, path)
    recorded_text(trigger["receipt"], f"{path}.receipt")
    if kind == "event":
        recorded_text(trigger["event"], f"{path}.event")
    if timestamp(trigger["check_by"], f"{path}.check_by") <= now:
        raise Invalid(f"{path}.check_by: 期限が過ぎている。実際の結果を照合する")


def check_lane(lane, path, now, seen):
    state = lane.get("state") if isinstance(lane, dict) else None
    if not isinstance(state, str) or state not in FIELDS:
        raise Invalid(f"{path}.state: 未定義の状態")
    fields = FIELDS[state]
    require_fields(lane, ("id", "state", *fields), path)
    lane_id = lane["id"]
    if not isinstance(lane_id, str) or not LANE_ID.fullmatch(lane_id):
        raise Invalid(f"{path}.id: 英小文字から始まる識別子が必要")
    if lane_id in seen:
        raise Invalid(f"{path}.id: 識別子が重複している")
    seen.add(lane_id)
    for field in fields:
        if field == "trigger":
            check_trigger(lane[field], f"{path}.trigger", now)
        elif field == "observed_at":
            if timestamp(lane[field], f"{path}.observed_at") > now:
                raise Invalid(f"{path}.observed_at: 実行確認は未来日時にできない")
        else:
            recorded_text(lane[field], f"{path}.{field}")


def main(args):
    usage = "使い方: python3 -I claude/continuation-check.py <非公開のJSONファイル | ->"
    if args in (["-h"], ["--help"]):
        print(usage)
        return 0
    if len(args) != 1:
        print(usage, file=sys.stderr)
        return 2
    try:
        source = read_declaration(args[0])
        if len(source) > MAX_BYTES:
            raise Invalid("宣言が 256 KiB を超えている")
        record = json.loads(source.decode("utf-8"), object_pairs_hook=unique_object,
                            parse_constant=reject_constant)
        require_fields(record, ("schema", "lanes"), "$")
        if type(record["schema"]) is not int or record["schema"] != 1:
            raise Invalid("$.schema: 整数の 1 が必要")
        if not isinstance(record["lanes"], list) or not 1 <= len(record["lanes"]) <= MAX_LANES:
            raise Invalid(f"$.lanes: 1〜{MAX_LANES} 件の記録が必要")
    except Invalid as error:
        print(error, file=sys.stderr)
        return 1
    except (OSError, ValueError, RecursionError):
        print("UTF-8 JSON の宣言を読み取れない", file=sys.stderr)
        return 1

    now = datetime.now(timezone.utc)
    invalid = False
    seen = set()
    for i, lane in enumerate(record["lanes"]):
        try:
            check_lane(lane, f"$.lanes[{i}]", now, seen)
        except Invalid as error:
            print(error, file=sys.stderr)
            invalid = True
    if invalid:
        return 1
    print(f"{len(seen)} 件の継続宣言を検査した（実行先は未照合）")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

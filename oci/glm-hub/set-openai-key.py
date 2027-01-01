# OpenAI の API キーを、受け手の鍵のファイルに書き足す。mise run harness:openai-key から、Ama が手で動かす。
# キーは画面に出さず、引数や履歴にも残さない。空のまま Enter で、書いてあるキーを消す。
import getpass, json, os

path = os.path.expanduser("~/.config/glm-hub/secrets.json")
with open(path) as f:
    data = json.load(f)
key = getpass.getpass("OpenAI の API キー (表示されません): ").strip()
if key and not key.startswith("sk-"):
    raise SystemExit("sk- で始まっていないので、保存しませんでした。")
if key:
    data["openaiApiKey"] = key
else:
    data.pop("openaiApiKey", None)
temp = path + ".tmp"
with os.fdopen(os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
    json.dump(data, f)
os.replace(temp, path)
print("保存しました。" if key else "消しました。")

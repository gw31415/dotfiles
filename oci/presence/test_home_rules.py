# python3 -m unittest oci/presence/test_home_rules.py
import importlib.machinery
import importlib.util
import os
import unittest
from datetime import datetime, timedelta, timezone

_p = os.path.join(os.path.dirname(__file__), "home-rules")
_l = importlib.machinery.SourceFileLoader("home_rules", _p)
hr = importlib.util.module_from_spec(importlib.util.spec_from_loader("home_rules", _l))
_l.exec_module(hr)

TOKYO = {"lat": 35.68, "lon": 139.77}
NIGHT = datetime(2026, 12, 4, 10, 0, tzinfo=timezone.utc).timestamp()  # 19 時 (JST)
NOON = datetime(2026, 12, 4, 3, 0, tzinfo=timezone.utc).timestamp()  # 12 時 (JST)


def iso(t):
    return datetime.fromtimestamp(t, timezone.utc).isoformat()


def ev(event, state, wifi, d=None, t=None, acc=10, since=None):
    return {"event": event, "state": state, "since": since, "wifi": {"connected": wifi},
            "location": None if d is None else {"distance_m": d, "accuracy_m": acc, "at": iso(t)}}


JST = timezone(timedelta(hours=9))


def at(day, h, m=0):
    return datetime(2026, 12, day, h, m, tzinfo=JST).timestamp()


def sky(to=8, west=None):
    """12/4〜5 の 1 時間ごとの予報。west は {時: W/m²} (毎日同じ)。"""
    times = [f"2026-12-0{d}T{h:02d}:00" for d in (4, 5) for h in range(24)]
    west = west or {}
    return {"time": times, "temperature_2m": [to] * 48, "west": [west.get(h, 0) for d in (4, 5) for h in range(24)]}


class T(unittest.TestCase):
    def setUp(self):
        self.ac = {"power": "off", "room_temp": None}  # 天井のセンサーは test_ceiling で
        self.sent, self.st = [], {}
        self.w = sky()
        self.r = hr.Rules(dict(hr.DEFAULTS), self.st, self.fake, TOKYO, log=lambda m: None, weather=lambda: self.w)

    def fake(self, args):
        if args == ["aircon", "status"]:
            return dict(self.ac)
        self.sent.append(" ".join(args))
        if args[:2] in (["aircon", "on"], ["aircon", "set"]):
            if args[:2] == ["aircon", "on"]:
                self.ac["power"] = "on"
            for k, v in zip(args[2::2], args[3::2]):
                self.ac[{"--mode": "mode", "--temp": "target_temp"}[k]] = v if k == "--mode" else int(v)

    def test_sun(self):
        self.assertLess(hr.sun_elevation(35.68, 139.77, NIGHT), 0)
        self.assertGreater(hr.sun_elevation(35.68, 139.77, NOON), 20)

    def test_model(self):
        r = self.r
        # 外 8 ℃、日が当たらない昼: 目標 23.5 になるには (23.5 − 0.2·8) / 0.8 = 27.4 → 27
        self.assertEqual(r.setpoint("heat", at(5, 12)), 27)
        self.assertAlmostEqual(r.lower(27, at(5, 12)), 23.2)
        # 西日 400 W/m² と外 18 ℃ なら下げる: (23.5 − 3.6 − 2) / 0.8 = 22.4 → 22
        self.w = sky(18, {15: 400, 16: 400})
        self.assertEqual(r.setpoint("heat", at(5, 15)), 22)
        # 夜 (0〜6 時) は目標 −1.5、朝 (6〜10 時) は +0.5
        self.w = sky(8)
        self.assertEqual(r.goal("heat", at(5, 1))[0], 22.0)
        self.assertEqual(r.goal("heat", at(5, 7))[0], 24.0)
        self.assertEqual(r.setpoint("heat", at(5, 1)), 26)  # (22 − 1.6) / 0.8 = 25.5 → 26
        self.assertEqual(r.setpoint("heat", at(5, 7)), 28)  # (24 − 1.6) / 0.8 = 28
        # 寒すぎれば set_range (暖房 18〜28) まで
        self.w = sky(-5)
        self.assertEqual(r.setpoint("heat", at(5, 7)), 28)
        # 止めたままの部屋: 外 + 4、西日 100 W/m² で +1
        self.w = sky(8, {15: 300})
        self.assertEqual(r.need(at(5, 12)), ("heat", 11.5))  # 12 ℃ < 23.5 − 1
        self.w = sky(20)
        self.assertEqual(r.need(at(5, 12)), (None, 0))  # 24 ℃ なら要らない
        self.w = sky(26, {15: 400})
        self.assertEqual(r.need(at(5, 15))[0], "cool")  # 26 + 4 + 4 = 34

    def test_adjust_follows_weather_and_learns_from_hand(self):
        r = self.r
        self.w = sky(8, {14: 400, 15: 400})
        self.ac.update(power="on", mode="heat", target_temp=25)
        r.adjust(at(5, 12))  # 日陰の昼 → 27
        self.assertEqual(self.ac["target_temp"], 27)
        r.adjust(at(5, 14))  # 西日 → (23.5 − 1.6 − 2) / 0.8 = 24.9 → 25
        self.assertEqual(self.ac["target_temp"], 25)
        # 手で 26 にした: そのときの下のほう 26 − 0.2·18 + 2 = 24.4 が新しい目標
        self.ac["target_temp"] = 26
        r.adjust(at(5, 14, 30))
        self.assertEqual(self.st["goal"]["heat"], 24.4)
        self.assertEqual(self.ac["target_temp"], 26)  # 同じ条件ならそのまま
        r.adjust(at(5, 18))  # 日が沈む → (24.4 − 1.6) / 0.8 = 28.5 → 28 (上限)
        self.assertEqual(self.ac["target_temp"], 28)
        # 夜に手で変えたら、夜の分 (−1.5) を引いて昼の目標として覚える
        self.ac["target_temp"] = 24
        r.adjust(at(5, 2))
        self.assertEqual(self.st["goal"]["heat"], round(24 - 0.2 * 16 + 1.5, 1))

    def test_ceiling(self):
        r = self.r
        self.ac.update(power="on", mode="heat", target_temp=27, room_temp=30)
        r.adjust(at(5, 12))  # 外 8 ℃ → 27 のまま。設定したばかりなので差はまだ覚えない
        self.assertEqual(self.sent, [])
        self.assertEqual(self.st.get("ceil", {}), {})
        r.adjust(at(5, 12, 30))  # 30 分変わらない: 天井 30 − 下 23.2 = 6.8 を覚える (初回は補正なし)
        self.assertEqual(self.st["ceil"]["heat"], 6.8)
        self.assertEqual(self.sent, [])
        # 天井がいつもより 3 ℃ 高い: 部屋は予測より暖かい → 目標を 0.5·3 = 1.5 下げる
        # (23.5 − 1.5 − 1.6) / 0.8 = 25.5 → 26
        self.ac["room_temp"] = 33
        r.adjust(at(5, 13))
        self.assertEqual(self.sent, ["aircon set --temp 26"])
        self.assertAlmostEqual(self.st["ceil"]["heat"], 7.1)  # 差を少しだけ覚え直す
        # 変えた直後は覚えない
        r.adjust(at(5, 13, 10))
        self.assertAlmostEqual(self.st["ceil"]["heat"], 7.1)
        # 補正は ceil_max (2 ℃) まで
        self.sent.clear()
        self.ac["room_temp"] = 40
        r.adjust(at(5, 13, 50))
        self.assertEqual(self.sent, ["aircon set --temp 25"])  # (23.5 − 2 − 1.6) / 0.8 = 24.9 → 25
        # 止まっているあいだは何もしない
        self.sent.clear()
        self.ac["power"] = "off"
        r.adjust(at(5, 14, 30))
        self.assertEqual(self.sent, [])

    def test_auto_mode_is_replaced(self):
        r = self.r
        self.ac.update(power="on", mode="auto", target_temp=25)
        r.adjust(at(5, 12))  # 外 8 ℃: 暖房が要る → 自動をやめて暖房に
        self.assertEqual(self.sent, ["aircon set --mode heat --temp 27"])
        self.assertEqual(self.st.get("goal"), None)  # 自動からの切り替えは手の変更として覚えない
        # エアコンなしで足りるなら自動のまま
        self.sent.clear()
        self.ac.update(mode="auto")
        self.w = sky(20)
        r.adjust(at(5, 12))
        self.assertEqual(self.sent, [])
        # 除湿は触らない
        self.ac.update(mode="dry")
        r.adjust(at(5, 12))
        self.assertEqual(self.sent, [])

    def test_wifi_off_at_home_does_nothing(self):
        r, t = self.r, at(4, 19)
        r.handle(ev("wifi", "home", True), t)
        r.handle(ev("wifi", "home", False), t + 60)  # 家で Wi-Fi を切った
        r.handle(ev("location", "home", False, 20, t + 120), t + 120)
        r.handle(ev("wifi", "home", True), t + 600)  # つなぎ直しても何もしない
        self.assertEqual(self.sent, [])

    def test_leave_region(self):
        r, t = self.r, at(4, 19)
        r.handle(ev("wifi", "home", True), t)
        # Region を leave した: Wi-Fi がまだつながったままでも待たずに消す
        r.handle(ev("region", "away", True, 150, t + 60), t + 60)
        self.assertEqual(self.sent, ["aircon off", "mainlight off", "lamp off"])
        # Pi の disconnected が遅れて届いても何もしない
        r.handle(ev("wifi", "away", False, 900, t + 660), t + 660)
        self.assertEqual(len(self.sent), 3)
        # enter で着いた (Wi-Fi はまだ): 暗いので照明
        self.sent.clear()
        r.handle(ev("region", "home", False, 80, t + 3000), t + 3000)
        self.assertEqual(self.sent[0], "mainlight on")

    def test_precondition_on_the_way_home(self):
        r, t = self.r, at(4, 19)
        # 外 8 ℃: 止めたまま 12 ℃、目標 23.5 → 11.5 ℃ 差 × 3 分 = 35 分前からつける
        r.handle(ev("wifi", "away", False, 20000, t), t)  # 出かけている
        self.sent.clear()
        # 止まっているあいだ・離れていくあいだはつけない
        r.handle(ev("location", "away", False, 20000, t + 600), t + 600)
        r.handle(ev("location", "away", False, 21000, t + 1200), t + 1200)
        self.assertEqual(self.sent, [])
        # 時速 36 km で近づく: 15 km 先は 25 分 → つける
        r.handle(ev("location", "away", False, 15000, t + 1800), t + 1800)
        self.assertEqual(self.sent, ["aircon on --mode heat --temp 27"])
        # 着いたら暗いので照明。エアコンはもうつけたので触らない
        r.handle(ev("wifi", "home", True, 0, t + 3000), t + 3000)
        self.assertEqual(self.sent[1:], ["mainlight on", "lamp on"])

    def test_not_yet_when_far(self):
        r, t = self.r, at(4, 19)
        self.w = sky(18)  # 止めたまま 22 ℃: 1.5 ℃ 差 → 10 分前でよい
        r.handle(ev("wifi", "away", False, 20000, t), t)
        r.handle(ev("location", "away", False, 10000, t + 100), t + 100)
        r.handle(ev("location", "away", False, 9000, t + 200), t + 200)  # 10 m/s で 15 分
        self.assertEqual(self.sent, [])
        r.handle(ev("location", "away", False, 5000, t + 600), t + 600)  # 8 分
        self.assertEqual(self.sent, ["aircon on --mode heat --temp 25"])

    def test_cancel_when_turning_back(self):
        r, t = self.r, at(4, 19)
        r.handle(ev("wifi", "away", False, 3000, t), t)
        r.handle(ev("location", "away", False, 3000, t + 60), t + 60)
        r.handle(ev("location", "away", False, 2500, t + 120), t + 120)
        self.assertEqual(self.sent, ["aircon on --mode heat --temp 27"])
        r.handle(ev("location", "away", False, 4000, t + 900), t + 900)
        self.assertEqual(self.sent[-1], "aircon off")

    def test_user_setting_kept_and_mild_day(self):
        r, t = self.r, at(4, 12)
        self.w = sky(20)  # エアコンなしで足りる
        r.handle(ev("wifi", "away", False, 3000, t), t)
        r.handle(ev("location", "away", False, 3000, t + 60), t + 60)
        r.handle(ev("location", "away", False, 2500, t + 120), t + 120)
        r.handle(ev("wifi", "home", True), t + 600)  # 昼なので照明もつけない
        self.assertEqual(self.sent, [])
        # 手でつけたエアコンは、着いたときに触らない
        self.w = sky(5)
        self.ac.update(power="on", mode="heat", target_temp=20)
        r.handle(ev("wifi", "away", False, 3000, t + 700), t + 700)
        self.sent.clear()
        self.ac["power"] = "on"
        r.handle(ev("wifi", "home", True), t + 800)
        self.assertEqual(self.sent, [])

    def test_arrive_without_wifi(self):
        r, t = self.r, at(4, 19)
        r.handle(ev("wifi", "away", False, 3000, t), t)
        r.handle(ev("location", "away", False, 50, t + 60), t + 60)  # Wi-Fi を切ったまま帰った
        self.assertEqual(self.sent, ["mainlight on", "lamp on", "aircon on --mode heat --temp 27"])

    def test_leave_with_old_location_at_home(self):
        # 12/9 20:10: Region を leave したとき、位置はまだ出る前の家の中 (17 m)。同時に起きた state の
        # イベントが後から動いても、出る前の位置では「着いた」としない
        r, t = self.r, at(4, 19)
        r.handle(ev("wifi", "home", True), t)
        since = iso(t + 1200)
        r.handle(ev("region", "away", True, 17, t + 60, since=since), t + 1201)
        r.handle(ev("state", "away", True, 17, t + 60, since=since), t + 1210)
        self.assertEqual(self.sent, ["aircon off", "mainlight off", "lamp off"])
        # leave のあとの位置が家の近くなら、Region の enter を取りこぼしても着いたとみる
        r.handle(ev("location", "away", False, 40, t + 3000, since=since), t + 3000)
        self.assertEqual(self.sent[3:5], ["mainlight on", "lamp on"])

    def test_morning(self):
        self.r.morning({"state": "away"}, at(5, 6))
        self.assertEqual(self.sent, [])
        self.r.morning({"state": "home"}, at(5, 6))
        self.assertEqual(self.sent, ["mainlight on", "lamp on"])

    def test_plan(self):
        lines = self.r.plan(at(5, 12))
        self.assertTrue(lines[0].startswith("12時"))


if __name__ == "__main__":
    unittest.main()

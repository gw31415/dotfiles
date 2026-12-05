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


def ev(event, state, wifi, d=None, t=None, acc=10):
    return {"event": event, "state": state, "wifi": {"connected": wifi},
            "location": None if d is None else {"distance_m": d, "accuracy_m": acc, "at": iso(t)}}


class T(unittest.TestCase):
    def setUp(self):
        self.ac = {"power": "off", "room_temp": 12}
        self.sent, self.st = [], {}
        self.r = hr.Rules(dict(hr.DEFAULTS), self.st, self.fake, TOKYO, log=lambda m: None)

    def fake(self, args):
        if args == ["aircon", "status"]:
            return dict(self.ac)
        self.sent.append(" ".join(args))
        if args[:2] == ["aircon", "on"]:
            self.ac.update(power="on", mode=args[3], target_temp=int(args[5]))
        if args[:2] == ["aircon", "set"]:
            self.ac["target_temp"] = int(args[3])

    def test_sun(self):
        self.assertLess(hr.sun_elevation(35.68, 139.77, NIGHT), 0)
        self.assertGreater(hr.sun_elevation(35.68, 139.77, NOON), 20)

    def test_wifi_off_at_home_does_nothing(self):
        r, t = self.r, NIGHT
        r.handle(ev("wifi", "home", True), t)
        r.handle(ev("wifi", "home", False), t + 60)  # 家で Wi-Fi を切った
        r.handle(ev("location", "home", False, 20, t + 120), t + 120)
        r.handle(ev("wifi", "home", True), t + 600)  # つなぎ直しても照明はつけない
        self.assertEqual(self.sent, [])

    def test_away_waits_for_wifi(self):
        r, t = self.r, NIGHT
        r.handle(ev("wifi", "home", True), t)
        # 位置は away だが Wi-Fi がつながったまま: 位置の誤りかもしれないので待つ
        r.handle(ev("location", "away", True, 400, t + 60), t + 60)
        self.assertEqual(self.sent, [])
        r.handle(ev("wifi", "away", False, 400, t + 60), t + 600)
        self.assertEqual(self.sent, ["aircon off", "mainlight off", "lamp off"])

    def test_precondition_on_the_way_home(self):
        r, t = self.r, NIGHT
        r.handle(ev("wifi", "away", False, 5000, t), t)  # 出かけている
        self.sent.clear()
        # 止まっているあいだ・離れていくあいだはつけない
        r.handle(ev("location", "away", False, 5000, t + 600), t + 600)
        r.handle(ev("location", "away", False, 6000, t + 1200), t + 1200)
        self.assertEqual(self.sent, [])
        # 時速 18 km で近づく。室温 12 ℃ → 暖房 22 ℃、10 ℃差で 30 分前から
        r.handle(ev("location", "away", False, 2000, t + 2000), t + 2000)  # 約 7 分 → つける
        self.assertEqual(self.sent, ["aircon on --mode heat --temp 22"])
        # 着いたら暗いので照明。エアコンはもうつけたので触らない
        r.handle(ev("wifi", "home", True, 2000, t + 2000), t + 2400)
        self.assertEqual(self.sent[1:], ["mainlight on"])

    def test_far_and_slow_waits(self):
        r, t = self.r, NIGHT
        r.handle(ev("wifi", "away", False, 20000, t), t)
        # 歩きで 10 km 先: 着くまで 2 時間以上なのでまだ
        r.handle(ev("location", "away", False, 10000, t + 100), t + 100)
        r.handle(ev("location", "away", False, 9900, t + 200), t + 200)
        self.assertEqual(self.sent, [])

    def test_cancel_when_turning_back(self):
        r, t = self.r, NOON
        r.handle(ev("wifi", "away", False, 3000, t), t)
        r.handle(ev("location", "away", False, 3000, t + 60), t + 60)
        r.handle(ev("location", "away", False, 2500, t + 120), t + 120)
        self.assertEqual(self.sent, ["aircon on --mode heat --temp 22"])
        r.handle(ev("location", "away", False, 4000, t + 900), t + 900)
        self.assertEqual(self.sent[-1], "aircon off")

    def test_user_setting_kept_and_mild_room(self):
        r, t = self.r, NOON
        self.ac["room_temp"] = 21  # ちょうどよい
        r.handle(ev("wifi", "away", False, 3000, t), t)
        r.handle(ev("location", "away", False, 3000, t + 60), t + 60)
        r.handle(ev("location", "away", False, 2500, t + 120), t + 120)
        r.handle(ev("wifi", "home", True), t + 600)  # 昼なので照明もつけない
        self.assertEqual(self.sent, [])
        # 手でつけたエアコンは触らない
        self.ac.update(power="on", room_temp=30)
        r.handle(ev("wifi", "home", True), t + 700)
        self.assertEqual(self.sent, [])

    def test_arrive_without_wifi(self):
        r, t = self.r, NIGHT
        self.ac["room_temp"] = 30
        r.handle(ev("wifi", "away", False, 3000, t), t)
        r.handle(ev("location", "away", False, 50, t + 60), t + 60)  # Wi-Fi を切ったまま帰った
        self.assertEqual(self.sent, ["mainlight on", "aircon on --mode cool --temp 26"])

    def at(self, h):  # 2026-12-05 の h 時 (JST)
        return datetime(2026, 12, 5, h, 0, tzinfo=timezone(timedelta(hours=9))).timestamp()

    def sky(self, west):  # 12/5 の 1 時間ごとの西日 (24 個)。最高気温 15 ℃ (暖房の季節)
        w = {"time": [f"2026-12-05T{h:02d}:00" for h in range(24)], "temperature_2m": [15] * 24, "west": west}
        self.r.weather = lambda: w

    def test_morning(self):
        self.r.morning({"state": "away"}, self.at(6))
        self.assertEqual(self.sent, [])
        self.r.morning({"state": "home"}, self.at(6))
        self.assertEqual(self.sent, ["mainlight on", "lamp on"])

    def test_bands(self):
        r = self.r
        self.ac.update(power="on", mode="heat", target_temp=22)
        r.adjust(self.at(0))  # 0 時: 涼しめ
        self.assertEqual(self.ac["target_temp"], 20)
        r.adjust(self.at(3))  # 同じ時間帯なら何もしない
        r.morning({"state": "home"}, self.at(6))  # 6 時: 22 に戻して +1
        self.assertEqual(self.ac["target_temp"], 23)
        r.adjust(self.at(10))  # 10 時: 元に戻す (天気が取れなければ天気の分は 0)
        self.assertEqual(self.ac["target_temp"], 22)
        self.assertEqual(self.sent, ["aircon set --temp 20", "aircon set --temp 23", "mainlight on", "lamp on",
                                     "aircon set --temp 22"])
        # ずらしたあとに手で変えたら、その温度を新しい基準にする
        self.sent.clear()
        self.ac.update(mode="cool", target_temp=26)
        r.adjust(self.at(1))
        self.ac["target_temp"] = 27
        r.adjust(self.at(6))
        self.assertEqual(self.sent, ["aircon set --temp 25", "aircon set --temp 28"])
        # 除湿はずらさない
        self.sent.clear()
        r.st.pop("shift")
        self.ac.update(mode="dry")
        r.adjust(self.at(12))
        self.assertEqual(self.sent, [])

    def test_west_sun(self):
        r = self.r
        west = [0] * 24
        west[14], west[15], west[16] = 330, 400, 300  # 13〜16 時に西日 (値はその時刻までの 1 時間)
        self.sky(west)
        self.ac.update(power="on", mode="auto", target_temp=26)
        r.adjust(self.at(11))  # 午前は日陰: +1
        self.assertEqual(self.ac["target_temp"], 27)
        r.adjust(self.at(13))  # 西日が来る: 26 に戻して −2
        self.assertEqual(self.ac["target_temp"], 24)
        r.adjust(self.at(16))  # 陰ったばかりはまだ暖かい
        self.assertEqual(self.ac["target_temp"], 24)
        r.adjust(self.at(17))  # 日が沈んだ: 元に戻す
        self.assertEqual(self.ac["target_temp"], 26)
        # 冷房の季節なら西日でも −1
        self.sky([0] * 13 + [400] * 11)
        r.weather()["temperature_2m"] = [30] * 24
        r.adjust(self.at(14))
        self.assertEqual(self.ac["target_temp"], 25)
        # 夜の涼しめと足しても delta_min (−3) まで
        self.ac.update(mode="heat", target_temp=22)
        r.st.pop("shift")
        self.sky([400] * 24)
        r.adjust(self.at(1))
        self.assertEqual(self.ac["target_temp"], 19)

    def test_night_targets_when_turning_on(self):
        r = self.r
        night = datetime(2026, 12, 4, 16, 0, tzinfo=timezone.utc).timestamp()  # 1 時 (JST)
        r.handle(ev("wifi", "away", False, 3000, night), night)
        r.handle(ev("location", "away", False, 50, night + 60), night + 60)
        self.assertIn("aircon on --mode heat --temp 20", self.sent)

    def test_morning_targets_when_turning_on(self):
        r = self.r
        t = datetime(2026, 12, 4, 23, 0, tzinfo=timezone.utc).timestamp()  # 8 時 (JST)
        r.handle(ev("wifi", "away", False, 3000, t), t)
        r.handle(ev("location", "away", False, 50, t + 60), t + 60)
        self.assertIn("aircon on --mode heat --temp 23", self.sent)


if __name__ == "__main__":
    unittest.main()

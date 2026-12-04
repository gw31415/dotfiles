# python3 -m unittest oci/presence/test_home_presence.py
import importlib.machinery
import importlib.util
import os
import unittest

_p = os.path.join(os.path.dirname(__file__), "home-presence")
_l = importlib.machinery.SourceFileLoader("home_presence", _p)
hp = importlib.util.module_from_spec(importlib.util.spec_from_loader("home_presence", _l))
_l.exec_module(hp)

HOME = (35.0, 139.0)
NEAR = (35.001, 139.0)  # 約 110 m
FAR = (35.03, 139.0)  # 約 3.3 km


class T(unittest.TestCase):
    def setUp(self):
        self.ev = []
        self.p = hp.Presence(emit=self.ev.append)

    def events(self):
        return [e["event"] for e in self.ev]

    def test_learn_home_and_stream_distance(self):
        p, t = self.p, 1_800_000_000
        # 家の位置を知らないうちは距離が無い
        p.location(*FAR, 30, t)
        self.assertIsNone(self.ev[-1]["location"]["distance_m"])
        # Wi-Fi につながる → home。そのあいだの位置で家を覚える (粗いものは使わない、より細かいもので覚え直す)
        p.wifi({"state": "connected", "ip": "192.168.68.63", "via": "announce"}, t + 10)
        p.location(*NEAR, 500, t + 20)
        self.assertFalse(self.ev[-1]["home_known"])
        p.location(*NEAR, 50, t + 30)
        p.location(*HOME, 10, t + 40)
        self.assertEqual(self.ev[-1]["location"]["distance_m"], 0)
        self.assertEqual(self.events(), ["location", "wifi", "state", "location", "home", "location", "home", "location"])
        # 座標は外に出さない
        self.assertNotIn("lat", str(p.snapshot()))
        # Wi-Fi が切れただけでは home のまま
        p.wifi({"state": "disconnected", "via": "check"}, t + 50)
        self.assertEqual(p.snapshot()["state"], "home")
        # 家から 110 m (精度 50) は leave_radius 200 の内なので home のまま、3.3 km で away。距離と速さを流す
        p.location(*NEAR, 50, t + 60)
        self.assertEqual(p.snapshot()["state"], "home")
        p.location(*FAR, 30, t + 70, vel=40)
        last = self.ev[-1]
        self.assertEqual((last["event"], last["state"]), ("state", "away"))
        self.assertEqual(last["location"]["distance_m"], 3336)
        self.assertEqual(last["location"]["velocity_kmh"], 40)
        # 帰る: 近づく距離が流れ、Wi-Fi で home
        p.location(*NEAR, 30, t + 200)
        self.assertEqual(self.ev[-1]["location"]["distance_m"], 111)
        p.wifi({"state": "connected"}, t + 220)
        self.assertEqual(p.snapshot()["state"], "home")
        # 帰る途中の位置が遅れて届いても away に戻らない (古い位置は捨てる)
        p.location(*FAR, 30, t + 210)
        self.assertEqual(p.snapshot()["state"], "home")

    def test_bad_fix_while_on_wifi(self):
        p, t = self.p, 1_800_000_000
        p.wifi({"state": "connected"}, t)
        p.location(*HOME, 10, t + 10)
        p.location(*FAR, 20, t + 20)  # 家にいるのに外れた位置
        self.assertEqual(p.snapshot()["state"], "away")
        p.location(*HOME, 10, t + 30)  # Wi-Fi にいたまま家の位置が届けば戻る
        self.assertEqual(p.snapshot()["state"], "home")

    def test_fixed_home(self):
        p = hp.Presence(home={"lat": HOME[0], "lon": HOME[1]}, emit=self.ev.append)
        p.wifi({"state": "connected"}, 1)
        p.location(*NEAR, 5, 2)  # 設定の家は覚え直さない
        self.assertNotIn("home", self.events())
        self.assertEqual(self.ev[-1]["location"]["distance_m"], 111)

    def test_room_beacon(self):
        p, t = self.p, 1_800_000_000
        p.location(*HOME, 10, t)
        # 部屋に入った → room と、away からの home
        p.room("room", True, t + 10)
        self.assertEqual(self.events()[-2:], ["room", "state"])
        self.assertEqual(self.ev[-1]["state"], "home")
        self.assertEqual(self.ev[-1]["room"]["in"], True)
        self.assertNotIn("t", self.ev[-1]["room"])
        # 出ただけでは away にしない
        p.room("room", False, t + 100)
        self.assertEqual(self.events()[-1], "room")
        self.assertEqual(self.ev[-1]["state"], "home")
        self.assertEqual(self.ev[-1]["room"]["in"], False)
        # 古い transition が後から届いても戻さない
        n = len(self.ev)
        p.room("room", True, t + 50)
        self.assertEqual(len(self.ev), n)

    def test_old_state_file_without_room(self):
        p = hp.Presence(saved={"state": "home", "since": None, "previous": None,
                               "home": None, "location": None, "wifi": None})
        self.assertIsNone(p.snapshot()["room"])


if __name__ == "__main__":
    unittest.main()

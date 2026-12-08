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
        # Wi-Fi が切れただけでも、遠い位置が届いただけでも home のまま (距離と速さは流す)
        p.wifi({"state": "disconnected", "via": "check"}, t + 50)
        p.location(*FAR, 30, t + 70, vel=40)
        self.assertEqual(p.snapshot()["state"], "home")
        self.assertEqual(self.ev[-1]["location"]["distance_m"], 3336)
        self.assertEqual(self.ev[-1]["location"]["velocity_kmh"], 40)

    def test_region(self):
        p, t = self.p, 1_800_000_000
        p.wifi({"state": "connected"}, t)
        # leave で away (Wi-Fi がつながったままでも)
        p.region("leave", t + 60)
        self.assertEqual([e["event"] for e in self.ev[-2:]], ["region", "state"])
        self.assertEqual(self.ev[-1]["state"], "away")
        self.assertEqual(self.ev[-1]["region"]["inside"], False)
        # 家の近くの位置が届いても away のまま
        p.location(*HOME, 10, t + 70)
        self.assertEqual(p.snapshot()["state"], "away")
        # 遅れて届いた古い enter は捨てる
        p.region("enter", t + 30)
        self.assertEqual(p.snapshot()["state"], "away")
        # enter で home
        p.region("enter", t + 600)
        self.assertEqual(p.snapshot()["state"], "home")

    def test_wifi_catches_missed_enter(self):
        p, t = self.p, 1_800_000_000
        p.region("leave", t)
        p.wifi({"state": "connected"}, t + 600)  # enter が届かなくても Wi-Fi で home
        self.assertEqual(p.snapshot()["state"], "home")

    def test_fixed_home(self):
        p = hp.Presence(home={"lat": HOME[0], "lon": HOME[1]}, emit=self.ev.append)
        p.wifi({"state": "connected"}, 1)
        p.location(*NEAR, 5, 2)  # 設定の家は覚え直さない
        self.assertNotIn("home", self.events())
        self.assertEqual(self.ev[-1]["location"]["distance_m"], 111)


if __name__ == "__main__":
    unittest.main()

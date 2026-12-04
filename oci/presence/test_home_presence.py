# python3 -m unittest oci/presence/test_home_presence.py
import importlib.machinery
import importlib.util
import os
import unittest

_p = os.path.join(os.path.dirname(__file__), "home-presence")
_l = importlib.machinery.SourceFileLoader("home_presence", _p)
hp = importlib.util.module_from_spec(importlib.util.spec_from_loader("home_presence", _l))
_l.exec_module(hp)

HOME = {"lat": 35.0, "lon": 139.0, "radius_m": 300}
FAR = (35.1, 139.0)  # 約 11 km
NEAR = (35.001, 139.0)  # 約 110 m


class T(unittest.TestCase):
    def setUp(self):
        self.changes = []
        self.p = hp.Presence(HOME, "home", lambda st: self.changes.append((st["previous"], st["state"])))

    def test_flow(self):
        p, t = self.p, 1_800_000_000
        p.location(*FAR, 50, t)
        p.wifi({"state": "disconnected", "via": "start"}, t + 1)
        self.assertEqual(p.snapshot()["state"], "away")
        # 帰ってくる: 家の Region に入った → near、Wi-Fi につないだ → home
        p.location(*FAR, 50, t + 100, "enter")
        self.assertEqual(p.snapshot()["state"], "near")
        p.wifi({"state": "connected", "ip": "192.168.68.63", "via": "announce"}, t + 200)
        self.assertEqual(p.snapshot()["state"], "home")
        # 帰る途中の位置が遅れて届いても home のまま
        p.location(*FAR, 50, t + 150)
        self.assertEqual(p.snapshot()["state"], "home")
        # Wi-Fi が切れただけでは home のまま (誤判定がある)
        p.wifi({"state": "disconnected", "via": "check"}, t + 300)
        self.assertEqual(p.snapshot()["state"], "home")
        # 家の Region を出た → away
        p.location(*NEAR, 10, t + 400, "leave")
        self.assertEqual(p.snapshot()["state"], "away")
        self.assertEqual(self.changes, [("near", "away"), ("away", "near"), ("near", "home"), ("home", "away")])

    def test_location_without_region(self):
        p, t = self.p, 1_800_000_000
        p.location(*FAR, 50, t)
        p.location(*NEAR, 20, t + 10)
        self.assertEqual(p.snapshot()["state"], "near")
        self.assertEqual(p.snapshot()["location"]["distance_m"], 111)
        # 古い位置は捨てる
        p.location(*FAR, 20, t + 5)
        self.assertEqual(p.snapshot()["state"], "near")

    def test_wifi_without_location(self):
        # 位置がまだ無ければ Wi-Fi だけで home / near
        p = self.p
        p.wifi({"state": "connected"}, 1)
        self.assertEqual(p.snapshot()["state"], "home")

    def test_region_only(self):
        # 家の位置を書いていなければ、Region の出入りだけを使う
        changes = []
        p, t = hp.Presence(None, "home", lambda st: changes.append(st["state"])), 1_800_000_000
        p.location(*FAR, 50, t)
        self.assertEqual(p.snapshot()["location"], None)
        p.location(*FAR, 50, t + 1, "leave")
        p.wifi({"state": "connected"}, t + 2)
        p.location(*NEAR, 50, t + 3, "leave")
        self.assertEqual(changes, ["away", "home", "away"])


if __name__ == "__main__":
    unittest.main()

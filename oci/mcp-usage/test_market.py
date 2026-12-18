import unittest
from market import search, clean_manifest
from manage import plan


class Market(unittest.TestCase):
    def test_sources(self):
        p = dict(name="demo", source="./plugins/demo", author={"name":"Anthropic"})
        f = dict(type="blob", mode="100644", path="plugins/demo/skills/sample/SKILL.md",sha="a"*40)
        def lookup(plugin=p,files=None):
            return search([plugin],dict(tree=files or [f],truncated=False),"b"*40,"sample")
        self.assertEqual(len(lookup()),1)
        self.assertFalse(lookup(dict(p,source="../other")))
        self.assertFalse(lookup(dict(p,author={"name":"third party"})))
        self.assertFalse(lookup(files=[dict(f,mode="120000")]))
        self.assertFalse(lookup(files=[f,dict(f,path="plugins/demo/run.sh")]))
        self.assertFalse(clean_manifest(dict(name="demo",author=p["author"],hooks={}),"demo"))
        self.assertFalse(lookup(dict(p,mcpServers={})))

    def test_upstream(self):
        for name in ("rex","motionscript"):
            for op in ("update","retire","auto","protected"):
                with self.assertRaisesRegex(ValueError,"upstream only"):
                    plan(op,name,{},move=op in ("auto","protected"))

    def test_cooldown(self):
        from market import recent
        from tempfile import TemporaryDirectory
        from pathlib import Path
        with TemporaryDirectory() as tmp:
            d=Path(tmp)
            f=d/'demo.sample'
            f.touch()
            now=f.stat().st_mtime
            self.assertTrue(recent(d,'demo/sample',now))
            self.assertFalse(recent(d,'demo/sample',now+30*86400))
            (d/'demo.sample.declined').touch()
            self.assertTrue(recent(d,'demo/sample',now+60*86400))
            self.assertFalse(recent(d,'demo/other',now))
            with self.assertRaises(ValueError):
                recent(d,'../demo',now)

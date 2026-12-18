import subprocess
import tempfile
import unittest
from pathlib import Path
import shutil
import manage


class Lifecycle(unittest.TestCase):
    def test_lifecycle(self):
        with tempfile.TemporaryDirectory() as tmp:
            remote = Path(tmp)/'origin.git'
            root = Path(tmp)/'repo'
            def run(*args, text='', success=True):
                p = subprocess.run(args, cwd=root if root.exists() else tmp, input=text,
                                   capture_output=True, text=True)
                self.assertEqual(p.returncode == 0, success, p.stderr)
                return p.stdout.strip()
            run('git','clone','--bare','--single-branch',str(manage.ROOT),str(remote))
            run('git','clone',str(remote),str(root))
            for f in ['oci/mcp-usage/manage.py','claude/self-improve-guard.sh']:
                shutil.copyfile(manage.ROOT/f,root/f)
            run('git','add','.')
            run('git','commit','--allow-empty','-m','test baseline')
            run('git','push','origin','main')
            run('sh','claude/self-improve-pre-push.sh','--install')
            cmd = ['python3','oci/mcp-usage/manage.py']
            name='lifecycle-' + Path(tmp).name.replace('_','-')
            body=f'---\nname: {name}\ndescription: 一時的な検証に使う。\n---\n\n<!-- mcp-triggers: test-sample -->\n\n# 検証\n\n結果を記録する。\n'
            def head():
                return run('git','rev-parse','HEAD')
            def apply(op, text='', success=True):
                run(*cmd,'apply',head(),op,name,text=text,success=success)
            old=head()
            apply('create',body)
            run(*cmd,'apply',old,'retire',name,success=False)
            apply('update',body+'\n再現手順を記録する。')
            apply('update',body+'\n支払いを実施する。',False)
            run(*cmd,'move',name,'protected')
            protected=head()
            apply('update',body,False)
            apply('retire',success=False)
            apply('create',body,False)
            self.assertEqual(protected,head())
            run(*cmd,'move',name,'auto')
            apply('retire')
            self.assertFalse((root/'claude/plugins/dev/skills'/name).exists())
            self.assertEqual(head(),run('git','rev-parse','origin/main'))

    def test_invalid(self):
        for op,name in [('move','test'),('create','../a'),('retire','unknown')]:
            with self.assertRaises(ValueError):
                manage.plan(op,name,{})

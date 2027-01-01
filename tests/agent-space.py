import os, subprocess, tempfile, time
from pathlib import Path
with tempfile.TemporaryDirectory() as d:
    os.environ['HOME'] = d
    root = Path(d).resolve() / '.cache/agent-scratch'
    tool = ['./files/agent-space']
    def sweep():
        subprocess.run(tool + ['sweep'], check=True)
    saved = Path(d) / 'saved'
    saved.write_text('keep')
    assert subprocess.call(tool + ['run','sh','-c','touch "$TMPDIR/test"; exit 9']) == 9
    assert not list(root.glob('job-*'))
    p = subprocess.Popen(tool + ['run','sh','-c','echo "$TMPDIR"; exec sleep 4'], stdout=subprocess.PIPE)
    path = Path(p.stdout.readline().decode().strip())
    (path / 'link').symlink_to(saved)
    (root / 'job-aaaaaaaa').symlink_to(saved.parent)
    os.utime(path, (1,1))
    p.kill()
    p.wait()
    sweep()
    assert path.exists()
    time.sleep(4)
    sweep()
    assert not path.exists() and saved.read_text() == 'keep'
    assert (root / 'job-aaaaaaaa').is_symlink()
    print('PASS')
    owner = subprocess.Popen(['sleep','30'])
    auto = Path(subprocess.check_output(tool + ['lease',str(owner.pid)], text=True).strip())
    os.utime(auto,(1,1))
    sweep()
    assert auto.exists()
    owner.kill()
    owner.wait()
    sweep()
    assert not auto.exists()
    import json
    repo = Path(d).resolve() / 'ghq/github.com/example/test'
    repo.mkdir(parents=True)
    def git(folder,*args):
        return subprocess.check_output(['git','-C',str(folder),*args]).strip()
    git(repo,'init','-q')
    git(repo,'config','user.name','fixture')
    git(repo,'config','user.email','fixture@example.invalid')
    git(repo,'commit','-qm','base','--allow-empty')
    req, task = 'req_' + 'b'*48, 'task_' + 'a'*32
    work = Path(d).resolve() / 'work/gpt-hub' / task / 'example/test'
    git(repo,'worktree','add','-q','-b','gpt/aaaaaaaa',str(work))
    (work/'unique').write_text('recover me')
    done = Path(d)/'.local/state/gpt-hub/done'/(req+'.json')
    done.parent.mkdir(parents=True)
    done.write_text(json.dumps(dict(requestId=req,taskId=task,result={'result':'failed'})))
    sweep()
    assert work.exists()
    os.utime(done,(1,1))
    again = Path(d)/'.local/state/gpt-hub/queue'/('req_'+'c'*48+'.json')
    again.parent.mkdir(parents=True)
    again.write_text(json.dumps(dict(taskId=task)))
    sweep()
    assert work.exists()
    again.unlink()
    sweep()
    assert not work.exists()
    assert git(repo,'show',f'refs/agent-recovery/gpt-hub/{task}/example/test^3:unique') == b'recover me'
    print('lease and recovery PASS')
    cold = root / 'job-readonly'
    cold.mkdir()
    (cold/'mod').mkdir()
    (cold/'mod/data').write_text('generated')
    (cold/'mod').chmod(0o555)
    os.utime(cold,(1,1))
    source = root / 'job-xxxxxxxx'
    (source/'.git').mkdir(parents=True)
    (source/'edit').write_text('unique')
    os.utime(source,(1,1))
    sweep()
    assert not cold.exists() and (source/'edit').read_text() == 'unique'
    print('read-only cache and repo protection PASS')

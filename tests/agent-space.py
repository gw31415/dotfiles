import os, subprocess, tempfile, time
from pathlib import Path
with tempfile.TemporaryDirectory() as d:
    os.environ['HOME'] = d
    root = Path(d).resolve() / '.cache/agent-scratch'
    tool = ['./files/agent-space']
    def sweep():
        subprocess.run(tool + ['sweep'], check=True)
    saved = Path(d) / 'work'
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

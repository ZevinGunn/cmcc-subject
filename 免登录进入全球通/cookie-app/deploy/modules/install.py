"""Install the two pinned distributions outside the source and account stores."""
from pathlib import Path
import hashlib
import sys
import zipfile

target = Path(__file__).resolve().parents[2] / '.workspace/cmcc-modules/1.0.0-1.2.0'
packages = {
    'cmcc-workspace-1.0.0': 'f51d728177c5e2ef9aecf67761faaf8d27d4842d37dbfbccace46a93280d1bac',
    'lingxi-welfare-1.2.0': 'e2f9a261007b32445258ac6492163412e6cef6b3c4b7c7852d432972e5f98567',
}
for name, digest in packages.items():
    archive = Path(sys.argv[1]) / (name + '.zip')
    if hashlib.sha256(archive.read_bytes()).hexdigest() != digest:
        raise SystemExit(name + ' 校验失败')
    plugin = name.startswith('lingxi-')
    with zipfile.ZipFile(archive) as source:
        for entry in source.namelist():
            if entry.endswith('/'):
                continue
            relative = Path(entry) if plugin else Path(entry).relative_to(name)
            if not plugin and relative.parts[0] not in ('activities','core','modules','web','recharge','requirements.txt','clients'):
                continue
            dest = (target / 'activities' if plugin else target) / relative
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(source.read(entry))
    print(name, '已安装')

import secrets
key = target.parent / 'gateway.key'
if not key.exists():
    key.touch(mode=0o600, exist_ok=False)
    key.write_text(secrets.token_hex(32))

if not (target.parent / 'deps/imageio_ffmpeg').is_dir():
    import subprocess
    subprocess.run([sys.executable, '-m', 'pip', 'install', '--target', str(target.parent / 'deps'),
                    '--only-binary=:all:', 'imageio-ffmpeg==0.8.1'], check=True)

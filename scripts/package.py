"""Build a reproducible unpacked-extension ZIP from an explicit file list."""
import hashlib
import json
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXT = ROOT / 'extension'
OUT = ROOT / 'dist'
FILES = {
    'manifest.json', 'content.js', 'worklet.js', 'prefetch.js', 'history.js',
    'popup.html', 'popup.js', '_locales/en/messages.json', '_locales/zh_TW/messages.json',
    'icons/icon16.png', 'icons/icon32.png', 'icons/icon48.png', 'icons/icon128.png',
}


def build():
    version = json.loads((EXT / 'manifest.json').read_text(encoding='utf-8'))['version']
    if not all(s.isdigit() for s in version.split('.')):
        raise ValueError('Invalid manifest version')
    files = {p.relative_to(EXT).as_posix() for p in EXT.rglob('*') if p.is_file()}
    if files != FILES:
        raise ValueError(f'Check extension file list: {files ^ FILES}')
    OUT.mkdir(exist_ok=True)
    archive = OUT / f'EarGuard-v{version}.zip'
    with zipfile.ZipFile(archive, 'w') as package:
        for key in sorted(FILES | {'LICENSE', 'THIRD_PARTY_NOTICES.md'}):
            path = (EXT if key in FILES else ROOT) / key
            if path.is_symlink() or not path.resolve().is_relative_to(ROOT):
                raise ValueError(key)
            data = path.read_bytes()
            if path.suffix != '.png':
                data = data.replace(b'\r\n', b'\n')
            info = zipfile.ZipInfo(key, (2026, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            package.writestr(info, data, compress_type=zipfile.ZIP_STORED)
    with zipfile.ZipFile(archive) as package:
        if package.testzip() is not None:
            raise ValueError('CRC error')
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    line = f'{digest}  {archive.name}\n'
    (OUT / 'SHA256SUMS').write_text(line, encoding='ascii', newline='\n')
    print(line.strip())


if __name__ == '__main__':
    build()

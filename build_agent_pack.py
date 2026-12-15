"""建置《COOL-LINE Antigravity 智慧安裝包》壓縮檔（同步輸出至 repo 與 D:\\桌面）。

執行後會：
  1. 清空並重建 dist/COOL-LINE_Antigravity安裝包/
  2. 僅複製 agent_pack/ 白名單內的引導與 CLI
  3. 複製 REPO_FILE_WHITELIST 全部乾淨原始碼至 <out>/repo/
  4. 掃描確定 0 夾帶任何本機 .env 機密與私人憑證檔
  5. 打包成 COOL-LINE_Antigravity安裝包.zip 至專案根目錄與 D:\\桌面
"""

from __future__ import annotations

import json
import shutil
import zipfile
from pathlib import Path

from build_wizard import assert_no_leaked_secrets, file_hashes, load_clean_repo_files, read_source

BASE_DIR = Path(__file__).resolve().parent
AGENT_PACK_SRC = BASE_DIR / "agent_pack"
DIST_PACK_DIR = BASE_DIR / "dist" / "COOL-LINE_Antigravity安裝包"
ZIP_NAME = "COOL-LINE_Antigravity安裝包.zip"
OUTPUT_REPO_ZIP = BASE_DIR / ZIP_NAME
OUTPUT_DESKTOP_ZIPS: list[Path] = [
    Path(r"D:\桌面") / ZIP_NAME,
    Path(r"C:\Users\User\Desktop") / ZIP_NAME,
]

FORBIDDEN_FILENAMES = {
    ".env",
    "gas_token.json",
    "gas_oauth_client.json",
    ".gas_deploy_config.json",
    ".install_state.json",
    "Code.personal.gs",
}


def build() -> None:
    if not AGENT_PACK_SRC.is_dir():
        raise FileNotFoundError(f"找不到 agent_pack 目錄：{AGENT_PACK_SRC}")

    if DIST_PACK_DIR.exists():
        shutil.rmtree(DIST_PACK_DIR)
    DIST_PACK_DIR.mkdir(parents=True, exist_ok=True)

    files = load_clean_repo_files()
    for rel in ("AGENTS.md", ".gitignore", "README_請先讀我.md", "installer.py",
                "requirements-installer.txt", ".agents/skills/cool-line-installer/SKILL.md"):
        contents = read_source(AGENT_PACK_SRC / rel)
        if rel == "installer.py":
            contents = contents.replace("UPLOAD_HASHES = {}", "UPLOAD_HASHES = " + json.dumps(file_hashes(files)))
        target = DIST_PACK_DIR / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(contents, encoding="utf-8")

    for rel, contents in files.items():
        target = DIST_PACK_DIR / "repo" / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(contents, encoding="utf-8")

    # 4. 全面檢查絕無禁止檔案或 .env 機密外洩
    all_texts: list[str] = []
    for p in DIST_PACK_DIR.rglob("*"):
        if not p.is_file():
            continue
        if p.name in FORBIDDEN_FILENAMES:
            raise RuntimeError(f"❌ 禁止的敏感檔案出現在安裝包：{p}")
        try:
            all_texts.append(p.read_text(encoding="utf-8"))
        except UnicodeDecodeError:
            pass
    assert_no_leaked_secrets("\n".join(all_texts))

    # 5. 打包成 ZIP（頂層資料夾名稱固定為 COOL-LINE_Antigravity安裝包/）
    OUTPUT_REPO_ZIP.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(OUTPUT_REPO_ZIP, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for file_path in sorted(DIST_PACK_DIR.rglob("*")):
            if file_path.is_file():
                arcname = Path("COOL-LINE_Antigravity安裝包") / file_path.relative_to(DIST_PACK_DIR)
                zf.write(file_path, arcname.as_posix())

    print(f"Generated: {OUTPUT_REPO_ZIP} ({OUTPUT_REPO_ZIP.stat().st_size:,} bytes)")
    for desktop_zip in OUTPUT_DESKTOP_ZIPS:
        if desktop_zip.parent.is_dir():
            shutil.copy2(OUTPUT_REPO_ZIP, desktop_zip)
            print(f"Generated: {desktop_zip} ({desktop_zip.stat().st_size:,} bytes)")


if __name__ == "__main__":
    build()

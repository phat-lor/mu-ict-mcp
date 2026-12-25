import { execFile } from "node:child_process";

// Only selected XML parts are read in memory. No general archive extraction,
// external relationships, macros, embedded files, network calls or shell.
const office = String.raw`
import io, re, sys, zipfile, xml.etree.ElementTree as ET
kind = sys.argv[1]
with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as archive:
    entries = archive.infolist()
    if len(entries) > 2048:
        raise ValueError("entry limit")
    names = {entry.filename for entry in entries}
    if len(names) != len(entries):
        raise ValueError("duplicate names")
    if kind == "docx":
        parts = ["word/document.xml"]
    else:
        parts = sorted((n for n in names if re.fullmatch(r"ppt/slides/slide[0-9]+\.xml", n)),
                       key=lambda n: int(re.search(r"[0-9]+", n).group()))
    if not parts or len(parts) > 100:
        raise ValueError("part count")
    remaining = 8 * 1024 * 1024
    for name in parts:
        info = archive.getinfo(name)
        if info.file_size > remaining or info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            raise ValueError("size or compression")
        with archive.open(info) as f:
            raw = f.read(remaining + 1)
        remaining -= len(raw)
        if remaining < 0 or b"<!DOCTYPE" in raw or b"<!ENTITY" in raw or b"\x00" in raw:
            raise ValueError("invalid XML")
        root = ET.fromstring(raw)
        for paragraph in root.iter():
            if paragraph.tag.rsplit("}", 1)[-1] == "p":
                print("".join(t.text or "" for t in paragraph.iter() if t.tag.rsplit("}", 1)[-1] == "t"))
`;

export type Extraction = { text: string } | { note: string };

export async function documentText(ext: string, data: Uint8Array): Promise<Extraction> {
  if (data.length > 2 * 1024 * 1024) return { note: "Document exceeds the 2 MiB limit." };
  const pdf = ext === "pdf";
  if (!pdf && ext !== "docx" && ext !== "pptx") return { note: "Unsupported document type." };
  if (pdf ? !Buffer.from(data.subarray(0, 5)).equals(Buffer.from("%PDF-")) : data[0] !== 80 || data[1] !== 75) {
    return { note: "The document signature does not match its extension." };
  }
  const program = pdf ? "pdftotext" : process.platform === "win32" ? "python" : "python3";
  const args = pdf ? ["-enc", "UTF-8", "-f", "1", "-l", "101", "-", "-"] : ["-I", "-S", "-X", "utf8", "-c", office, ext];
  return new Promise(resolve => {
    const child = execFile(program, args, {
      timeout: 8000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, encoding: "utf8", windowsHide: true,
      env: { PATH: process.env.PATH, ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot }) },
    }, (error, stdout) => {
      if (error) {
        resolve({ note: error.code === "ENOENT" ? `Local extraction needs ${program} on PATH.`
          : "Local extraction failed. The document may be encrypted, damaged or over the processing limits." });
        return;
      }
      // Poppler places a form feed at each page boundary, including after the last page.
      if (pdf && stdout.split("\f").length > 101) {
        resolve({ note: "PDF exceeds the 100 page limit." });
        return;
      }
      const text = stdout.replaceAll("\f", "\n\n").trim();
      resolve(text ? { text } : { note: "No embedded text found. Image-only documents require OCR." });
    });
    // Early exit (e.g. missing helper) can close stdin before the write completes.
    child.stdin?.on("error", () => resolve({ note: "Local document helper closed its input." }));
    child.stdin?.end(data);
  });
}

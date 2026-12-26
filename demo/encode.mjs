// Turns a recording into what the website and the README use: small videos, a still of each, and one GIF with captions.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const IN = path.resolve(process.argv[2] || "recording"),
  OUT = path.join(IN, "media"),
  { clips } = JSON.parse(fs.readFileSync(path.join(IN, "demo.json"), "utf8")),
  names = Object.keys(clips);
fs.mkdirSync(OUT, { recursive: true });
fs.copyFileSync(path.join(IN, "demo.json"), path.join(OUT, "demo.json"));
const ffmpeg = (...a) => execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...a.map(String)], { stdio: "inherit" });

for (const n of names) {
  const src = path.join(IN, `${n}.mkv`);
  const from = ["-ss", clips[n].skip, "-i", src];
  ffmpeg(...from, "-c:v", "libx264", "-preset", "veryslow", "-crf", 23, "-pix_fmt", "yuv420p", "-movflags", "+faststart", path.join(OUT, `${n}.mp4`)); // prettier-ignore
  ffmpeg(...from, "-frames:v", 1, "-quality", 82, path.join(OUT, `${n}.webp`));
  ffmpeg(...from, "-vf", "fps=1/1.5,scale=800:-1,tile=3x4", "-frames:v", 1, path.join(IN, `${n}-sheet.png`)); // to check by eye
}

ffmpeg("-i", path.join(IN, "sidebar.png"), "-quality", 90, path.join(OUT, "sidebar.webp"));

// The GIF: all clips after each other, a bar below with what is happening.
const BAR = 64,
  FONT = "/usr/share/fonts/truetype/jetbrains-mono/JetBrainsMono-Regular.ttf",
  COLOR = { you: "0xF2C14E", agent: "0xDDE3EC", result: "0xFF8F88" };
const parts = names.map((n, i) => {
  const { seconds, cues } = clips[n];
  const words = cues.map((c, k) => {
    const file = path.join(IN, `${n}-${k}.txt`);
    fs.writeFileSync(file, c.who === "agent" ? `$ ${c.text}` : c.text);
    const until = cues[k + 1]?.at ?? seconds + 1;
    return `drawtext=fontfile=${FONT}:textfile=${file}:expansion=none:fontsize=17:fontcolor=${COLOR[c.who]}:x=20:y=h-${BAR / 2}-8:enable='between(t,${c.at},${until - 0.01})'`;
  });
  return `[${i}:v]fps=12,scale=1000:-2:flags=lanczos,pad=iw:ih+${BAR}:0:0:0x17191D,${words.join(",")},setpts=PTS/1.15[v${i}]`;
});
const all = `${parts.join(";")};${names.map((_, i) => `[v${i}]`).join("")}concat=n=${names.length}:v=1:a=0`;
const inputs = names.flatMap((n) => ["-ss", clips[n].skip, "-i", path.join(IN, `${n}.mkv`)]);
ffmpeg(
  ...inputs,
  "-filter_complex",
  `${all},split[x][y];[x]palettegen=max_colors=128:stats_mode=diff[p];[y][p]paletteuse=dither=none:diff_mode=rectangle`,
  path.join(OUT, "demo.gif"),
);
for (const f of fs.readdirSync(OUT)) console.log(f, Math.round(fs.statSync(path.join(OUT, f)).size / 1024), "kB");

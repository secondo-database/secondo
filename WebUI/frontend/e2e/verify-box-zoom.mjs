// Verifies zooming to a dragged box: via the toolbar button (one drag, then back
// to panning) and via Shift+drag, in the Cartesian and the geographic view. A
// box too small to mean anything, and Esc mid-drag, leave the view alone.
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const puppeteer = require("puppeteer-core");

const URL = process.env.WEBUI_URL ?? "http://127.0.0.1:5173/";
const CHROMIUM = process.env.CHROMIUM ?? "/usr/bin/chromium";

const browser = await puppeteer.launch({
  executablePath: CHROMIUM,
  headless: "new",
  args: ["--no-sandbox", "--use-gl=angle", "--use-angle=swiftshader",
         "--enable-unsafe-swiftshader", "--window-size=1280,800"],
});

let fails = 0;
const check = (c, m) => { console.log(`${c ? "PASS" : "FAIL"} ${m}`); if (!c) fails++; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  page.on("pageerror", (e) => console.log("[pageerror]", e.message));

  async function runCmd(cmd) {
    await page.click(".input textarea");
    await page.$eval(".input textarea", (el) => (el.value = ""));
    await page.type(".input textarea", cmd);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => !document.querySelector(".log .entry.pending"),
      { timeout: 30000 }).catch(() => undefined);
    await wait(800);
  }
  const zoom = () => page.$eval(".mapview", (el) => Number(el.dataset.zoom));
  // The zoom animates for 300ms, which under SwiftShader with a basemap can
  // be a few frames of half a second each: when a zoom is expected, wait for
  // it to leave where it started and then stop moving, not a fixed time.
  const settled = async (from) => {
    await wait(700);
    if (from === undefined) return;
    let last = NaN;
    for (let i = 0; i < 40; i++) {
      const z = await zoom();
      if (z !== from && z === last) return;
      last = z;
      await wait(500);
    }
  };
  const mode = () => page.$eval(".mapview", (el) => el.dataset.boxZoom === "true");
  const canvas = () => page.$eval(".mapview canvas", (c) => {
    const r = c.getBoundingClientRect();
    return { w: r.width, h: r.height };
  });

  await page.goto(URL, { waitUntil: "networkidle0" });
  await runCmd("open database berlintest");
  await runCmd("query strassen");

  const box = await (await page.$(".mapview")).boundingBox();
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  // A 200x100 box left of and above the middle: clear of the controls.
  const drag = async ({ shift = false, w = 200, h = 100, escape = false, zooms = true } = {}) => {
    const from = await zoom();
    if (shift) await page.keyboard.down("Shift");
    await page.mouse.move(cx - w, cy - h);
    await page.mouse.down();
    await page.mouse.move(cx - w / 2, cy - h / 2, { steps: 4 });
    await page.mouse.move(cx, cy, { steps: 4 });
    const shown = !!(await page.$(".zoom-box"));
    if (escape) await page.keyboard.press("Escape");
    await page.mouse.up();
    if (shift) await page.keyboard.up("Shift");
    await settled(zooms ? from : undefined);
    return shown;
  };
  const expected = async (w, h) => {
    const c = await canvas();
    return Math.log2(Math.min(c.w / w, c.h / h));
  };
  const near = (a, b) => Math.abs(a - b) < 0.05;

  // --- the button -----------------------------------------------------------
  check(!(await mode()), "box zoom is off to begin with");
  await page.click(".zoom-box-toggle");
  check(await mode(), "the button turns it on");
  check(!!(await page.$(".draw-hint")), "and says what to do");
  let z0 = await zoom();
  let shown = await drag();
  let z1 = await zoom();
  let want = await expected(200, 100);
  check(shown, "the box is drawn while dragging");
  check(near(z1 - z0, want), `the button + drag zooms in by ${want.toFixed(2)} (${(z1 - z0).toFixed(3)})`);
  check(!(await mode()), "and the mode ends after one box");
  check(!(await page.$(".zoom-box")), "and the box is gone");

  // --- a box too small to mean anything ------------------------------------
  await page.click(".zoom-box-toggle");
  z0 = await zoom();
  await drag({ w: 3, h: 3, zooms: false });
  check(near(await zoom(), z0), "a 3px drag leaves the view alone");
  check(await mode(), "and keeps the mode on for another try");

  // --- Esc mid-drag --------------------------------------------------------
  await drag({ escape: true, zooms: false });
  check(near(await zoom(), z0), "Esc during the drag leaves the view alone");
  check(!(await mode()), "and ends the mode");

  // --- Shift+drag, no button ------------------------------------------------
  z0 = await zoom();
  await drag({ shift: true, w: 300, h: 120 });
  z1 = await zoom();
  want = await expected(300, 120);
  check(near(z1 - z0, want), `Shift+drag zooms in by ${want.toFixed(2)} (${(z1 - z0).toFixed(3)})`);
  check(!(await mode()), "without turning the mode on");

  // A plain drag still pans: the zoom stays put.
  z0 = await zoom();
  await drag({ zooms: false });
  check(near(await zoom(), z0) && !(await page.$(".zoom-box")), "a plain drag pans, it does not box-zoom");

  // After a pan deck's view state carries zoomX/zoomY, which used to make it
  // ignore every zoom set from outside -- "+" changed the state, not the map.
  // So compare what is drawn, not data-zoom.
  const shot = async () => (await (await page.$(".mapview canvas")).screenshot()).toString("base64");
  const before = await shot();
  await page.click('.zoom-ctl button[title="Zoom in"]');
  await wait(500);
  check(before !== (await shot()), "after a pan, + still zooms the drawn map");

  // --- geographic view -------------------------------------------------------
  await page.select(".projection-ctl select", "berlinmod");
  await wait(1500);
  check(await page.$eval(".mapview", (el) => el.dataset.geographic === "true"), "now geographic");
  z0 = await zoom();
  await drag({ shift: true });
  z1 = await zoom();
  want = await expected(200, 100);
  check(near(z1 - z0, want), `Shift+drag over OSM zooms in by ${want.toFixed(2)} (${(z1 - z0).toFixed(3)})`);
  await page.click(".zoom-box-toggle");
  z0 = await zoom();
  await drag();
  z1 = await zoom();
  check(near(z1 - z0, want), `so does the button over OSM (${(z1 - z0).toFixed(3)})`);
  await page.select(".projection-ctl select", "none");
} catch (e) {
  console.log("FAIL exception:", e.message);
  fails++;
} finally {
  await browser.close();
}
process.exit(fails ? 1 : 0);

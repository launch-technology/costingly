/**
 * Check the PACKAGED app:  npm run check:packaged
 *
 * The window suites run the app from this folder, with this folder's
 * node_modules and the Node that is on the PATH. An installed copy has
 * neither. This takes the app as build:installer packaged it (the folder the
 * installer is made from, build/installer/win-unpacked), moves a copy OUT of
 * the repository, takes Node off the PATH, and drives it:
 *
 *   1. On a machine with nothing set up it opens on the welcome screen, and
 *      creates nothing
 *   2. It creates a database with the engine and migrations it carries
 *   3. Stop, Start and Restart work
 *   4. A second copy exits and leaves the first one running
 *   5. Quitting stops the database
 *
 * It does not run the installer — that changes the machine. It checks what
 * the installer installs. And it does not package: a check checks, the build
 * builds. `npm run check:packaged` runs build:installer first and then this,
 * which is also the order the release workflow runs them in, so the folder
 * checked is the one the shipped installer was made from.
 *
 * Not part of `npm test`: the build takes minutes and this copies half a
 * gigabyte. Run it when the packaging, the dependencies, or the Electron
 * version change.
 *
 * Uses a throwaway profile under the temp folder and removes everything it
 * made. Windows-only, like the app.
 */

import { randomBytes } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import type { ElectronApplication, Page } from "playwright";

import {
  createChecks,
  expectHeadline,
  expectVisible,
  launchPackaged,
  launchSecondCopy,
  quit,
  skipUnlessWindows,
  until,
} from "../tests/desktop-harness.mjs";
import { EXECUTABLE, EXTENSION_FILE, EXTENSION_RESOURCE_DIR, UNPACKED } from "./installer-config.mjs";

skipUnlessWindows();

// A folder with a random name, created for this user alone: a fixed name under
// the shared temp folder is one somebody else could have made first.
const WORK = await mkdtemp(join(tmpdir(), "costingly-packaged-check-"));
const APP = join(WORK, "app");
const HOME = join(WORK, "profile");
const DESKTOP = `${HOME}-desktop`;
const EXE = join(APP, EXECUTABLE);

const checks = createChecks(15);
const { eq, ok } = checks;

// ---------------------------------------------------------------------------
// Take the packaged app, and move a copy out of the repository
// ---------------------------------------------------------------------------

if (!existsSync(join(UNPACKED, EXECUTABLE))) {
  console.error(`${join(UNPACKED, EXECUTABLE)} is not there. Run npm run build:installer first: this checks what that built.`);
  await rm(WORK, { recursive: true, force: true });
  process.exit(1);
}
ok(true, `the packaged app is at ${UNPACKED}`);

// The Claude Desktop extension travels with the app, at the app's version, and
// is the only thing in its folder: anything else there would be shown to the
// user as a file to install.
{
  const folder = join(UNPACKED, "resources", EXTENSION_RESOURCE_DIR);
  const inside = existsSync(folder) ? readdirSync(folder) : [];
  eq(inside, [EXTENSION_FILE], `THE EXTENSION IS IN THE PACKAGE, at the app's version, alone: resources/${EXTENSION_RESOURCE_DIR}/${EXTENSION_FILE}`);
}

// Node looks for a package in every folder above the file that asks for it. A
// copy left inside the repository could find the repository's node_modules and
// pass with a dependency missing from its own.
await cp(UNPACKED, APP, { recursive: true });

// The profile's config, written by hand. Importing the source tree's own
// writer would do, but this check is about the packaged app reading what is on
// disk, and nothing from src/ should be running alongside it.
const CONFIG = JSON.stringify({
  plaidClientId: "placeholder-client-id",
  plaidSecret: "placeholder-secret",
  encryptionKey: randomBytes(32).toString("base64"),
});

/** The PATH with every folder that holds a Node taken out. */
function pathWithoutNode(): Record<string, string> {
  const key = Object.keys(process.env).find((name) => name.toLowerCase() === "path") ?? "Path";
  const kept = (process.env[key] ?? "")
    .split(delimiter)
    .filter((dir) => dir !== "" && !existsSync(join(dir, "node.exe")));
  return { [key]: kept.join(delimiter) };
}
const ENV = pathWithoutNode();
const open = (timeout?: number): Promise<ElectronApplication> => launchPackaged(EXE, HOME, ENV, timeout);
const run = promisify((await import("node:child_process")).execFile);

const action = (page: Page, name: string) => page.getByTestId(`database-action-${name}`);

/** Is a database program from the packaged copy running? */
async function databaseRunning(): Promise<boolean> {
  const { execFile } = await import("node:child_process");
  return new Promise((resolve) => {
    execFile(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `@(Get-CimInstance Win32_Process -Filter "Name='postgres.exe'" | ? { $_.Path -and $_.Path.StartsWith('${APP}', 'CurrentCultureIgnoreCase') }).Count`,
      ],
      (_error, stdout) => resolve(Number(stdout.trim()) > 0),
    );
  });
}

try {
  // =========================================================================
  // 1. Nothing set up: the welcome screen, and nothing created
  // =========================================================================

  let app = await open();
  let page = await app.firstWindow();

  await expectVisible(checks, page.getByTestId("welcome-step"), "THE PACKAGED APP OPENS, on the welcome screen");
  eq(await app.evaluate(({ app: a }) => a.isPackaged), true, "and it knows it is a packaged app");
  eq(await app.evaluate(({ app: a }) => a.getName()), "Costingly", "named Costingly");
  ok(!existsSync(HOME), "opening it created no profile");
  eq(await quit(app), 0, "it quits cleanly");

  // =========================================================================
  // 2. Keys in place: the database is created from what the package carries
  // =========================================================================

  await mkdir(HOME, { recursive: true });
  await writeFile(join(HOME, "config.json"), CONFIG);

  app = await open();
  page = await app.firstWindow();

  await expectVisible(checks, page.getByTestId("database-step"), "with keys saved it goes straight to the database step");
  const created = await expectVisible(
    checks,
    page.getByTestId("database-continue"),
    "THE DATABASE IS CREATED — the packaged engine and migrations work",
    180_000,
  );
  if (!created) {
    const said = await page.getByTestId("database-error").textContent().catch(() => null);
    checks.note(`the database step said: ${said ?? "<nothing>"}`);
  } else {
    await page.getByTestId("database-continue").click();
    await page.getByTestId("finish-continue").click();

    // Setup ends on Accounts. Linking a bank opens costingly's local link page
    // in the browser, so that page has to have been packaged.
    await expectVisible(checks, page.getByTestId("accounts-screen"), "setup ends on the Accounts screen");
    ok(existsSync(join(APP, "resources", "app", "public", "index.html")), "the local link page is in the package");
    await page.getByTestId("nav-status").click();

    await expectHeadline(checks, page, "database", /^Running$/, "the status screen shows the database Running");
    const section = (await page.getByTestId("section-database").textContent()) ?? "";
    ok(/Schema version: \S+/.test(section), "with its tables created");
    ok(await databaseRunning(), "and the database program running is the packaged one");

    // The Claude Desktop screen of the PACKAGED app points at the file the
    // installer placed, not at build/: the one place `isPackaged` matters.
    await page.getByTestId("nav-claude-desktop").click();
    await page.locator("[data-testid='claude-desktop-screen'][data-file='found']").waitFor({ timeout: 15_000 }).catch(() => {});
    const shownFile = (await page.getByTestId("claude-desktop-file").textContent()) ?? "";
    eq(shownFile, join(APP, "resources", EXTENSION_RESOURCE_DIR, EXTENSION_FILE), "THE CLAUDE DESKTOP SCREEN NAMES THE PACKAGED EXTENSION FILE");
    eq(await page.getByTestId("claude-desktop-screen").getAttribute("data-state"), "never", "and says Claude Desktop has not connected");
    await page.getByTestId("nav-status").click();

    // The app's own log, beside its settings file: the packaged app found its
    // folder and wrote to it.
    const appLog = join(DESKTOP, "costingly.log");
    ok(existsSync(appLog), "the packaged app writes its log beside its settings file");
    ok(/INFO  Costingly \S+ starting/.test(existsSync(appLog) ? readFileSync(appLog, "utf8") : ""), "with a line for the app starting");

    // =======================================================================
    // 3. Stop, Start, Restart
    // =======================================================================

    await action(page, "stop").click();
    await expectHeadline(checks, page, "database", /^Stopped$/, "Stop stops it");
    ok(await until(async () => !(await databaseRunning()), 15_000), "and its program is gone");

    await action(page, "start").click();
    await expectHeadline(checks, page, "database", /^Running$/, "Start starts it");

    await action(page, "restart").click();
    await page.locator("[data-testid='database-actions'][data-running='restart']").waitFor({ timeout: 10_000 }).catch(() => {});
    await expectHeadline(checks, page, "database", /^Running$/, "Restart brings it back", 60_000);

    // =======================================================================
    // 4. A second copy
    // =======================================================================

    const second = await launchSecondCopy(HOME, open);
    ok(second !== "did not exit", `a second copy exits (${second})`);
    await expectHeadline(checks, page, "database", /^Running$/, "and the first copy carries on");

    // =======================================================================
    // 5. Start at sign-in registers THIS executable
    // =======================================================================
    // Run from source the registration points at the development Electron;
    // installed, it must point at Costingly.exe. On, read, off — and the
    // machine's own registration, if it had one, is put back at the end.

    const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
    const registration = async (): Promise<string | null> => {
      try {
        const { stdout } = await run("reg", ["query", RUN_KEY, "/v", "Costingly"], { windowsHide: true });
        return /^\s*Costingly\s+REG_SZ\s+(.*)$/m.exec(stdout)?.[1]?.trim() ?? null;
      } catch {
        return null;
      }
    };
    const before = await registration();
    try {
      await page.getByTestId("nav-settings").click();
      await page.locator("[data-testid='settings-screen'][data-state='ready']").waitFor({ timeout: 15_000 });
      await page.getByTestId("start-at-sign-in").check();
      await page.getByTestId("start-at-sign-in-confirmed").waitFor({ timeout: 15_000 });
      const registered = await registration();
      ok(
        registered !== null && registered.toLowerCase().includes(EXE.toLowerCase()) && registered.includes("--hidden"),
        `start at sign-in registers the packaged Costingly.exe, launching hidden (${registered?.slice(0, 80)}…)`,
      );
      await page.getByTestId("start-at-sign-in").uncheck();
      await until(async () => (await registration()) === null, 15_000);
      eq(await registration(), null, "and turning it off removes the registration");
    } finally {
      if (before === null) await run("reg", ["delete", RUN_KEY, "/v", "Costingly", "/f"], { windowsHide: true }).catch(() => {});
      else await run("reg", ["add", RUN_KEY, "/v", "Costingly", "/d", before, "/f"], { windowsHide: true }).catch(() => {});
    }

    // =======================================================================
    // 6. The MCP endpoint answers a local client with the packaged app's token
    // =======================================================================
    // MCP's HTTP transport brings packages of its own. Connecting the way any
    // local client would proves they made it into the package.

    const connection = JSON.parse(readFileSync(join(DESKTOP, "mcp.json"), "utf8")) as { port?: number; token?: string };
    ok(
      typeof connection.port === "number" && typeof connection.token === "string",
      "the packaged app wrote its endpoint's port and token beside its settings",
    );
    if (typeof connection.port === "number" && typeof connection.token === "string") {
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
      const client = new Client({ name: "check-packaged", version: "0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${connection.port}/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${connection.token}` } },
        }),
      );
      const { tools } = await client.listTools();
      eq(
        tools.map((t) => t.name).sort(),
        [
          "check_costingly",
          "describe_database",
          "link_bank",
          "query",
          "relink_bank",
          "restart_database",
          "setup_costingly",
          "sync",
          "sync_status",
          "unlink_bank",
        ],
        "A LOCAL MCP CLIENT CONNECTS TO THE PACKAGED APP and is offered all ten tools",
      );
      const status = await client.callTool({ name: "sync_status", arguments: {} });
      ok(/No sync has run/.test(((status.content as Array<{ text?: string }>)[0]?.text) ?? ""), "sync_status answers: nothing has run yet");
      await client.close();

      // The bank-link page is served by the packaged app itself now, not by a
      // server started on demand.
      const page = await fetch(`http://127.0.0.1:${connection.port}/pages/link`);
      ok(page.ok && /Plaid/.test(await page.text()), "THE LINK PAGE IS SERVED BY THE PACKAGED APP at /pages/link");
    }

    // =======================================================================
    // 7. Quit stops the database
    // =======================================================================

    eq(await quit(app), 0, "Quit exits cleanly");
    ok(await until(async () => !(await databaseRunning()), 15_000), "AND STOPS THE DATABASE");
  }
} finally {
  // Whatever happened above, leave nothing running and nothing behind.
  const { execFile } = await import("node:child_process");
  await new Promise<void>((resolve) => {
    execFile(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `Get-CimInstance Win32_Process | ? { $_.Path -and $_.Path.StartsWith('${APP}', 'CurrentCultureIgnoreCase') } | % { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
      ],
      () => resolve(),
    );
  });
  for (const dir of [WORK, DESKTOP]) {
    await rm(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 }).catch(() => {});
  }
  ok(!existsSync(WORK), "the throwaway copy and profile are removed");
}

checks.finish();

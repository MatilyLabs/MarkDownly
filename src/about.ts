import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { Update } from "@tauri-apps/plugin-updater";
import license from "../LICENSE?raw";
import logo from "../src-tauri/icons/icon.png";

const repository = "MatilyLabs/MarkDownly";
const releaseSite = "https://github.com/" + repository;
const platformNames: Record<string, string> = { windows: "Windows", macos: "macOS", linux: "Linux" };
const lastCheckKey = "markdownly.last-update-check";

interface AboutOptions {
  native: boolean;
  announce(message: string): void;
  installWhenReady(install: () => Promise<void>): Promise<boolean>;
}

export function setupAbout({ native, announce, installWhenReady }: AboutOptions) {
  const dialog = document.querySelector<HTMLDialogElement>("#about")!;
  const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const open = el<HTMLButtonElement>("about-open");
  const checkButton = el<HTMLButtonElement>("check-update");
  const installButton = el<HTMLButtonElement>("install-update");
  const close = el<HTMLButtonElement>("about-close");
  const status = el("update-status");
  const notes = el("update-notes");
  const stars = el<HTMLAnchorElement>("about-stars");
  const bug = el<HTMLAnchorElement>("about-bug");
  const issue = new URL(releaseSite + "/issues/new");
  const feature = new URL(issue);
  feature.searchParams.set("title", "Feature request");
  feature.searchParams.set("body", "What would you like MarkDownly to do?\n\nHow would you use it?\n");
  el<HTMLImageElement>("about-icon").src = logo;
  el<HTMLAnchorElement>("about-releases").href = releaseSite + "/releases";
  el<HTMLAnchorElement>("about-feature").href = feature.href;
  el("about-license").textContent = license.trim();
  stars.href = releaseSite;
  bug.href = issue.href;
  let update: Update | null = null;
  let checking = false;
  let installing = false;
  let fetchedStars = false;

  for (const link of dialog.querySelectorAll("a")) {
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    if (native) link.addEventListener("click", event => {
      event.preventDefault();
      void openUrl(link.href).catch(() => announce("The link could not be opened."));
    });
  }

  if (native) {
    void Promise.all([getVersion(), invoke<[string, string]>("app_platform")]).then(([version, [os, arch]]) => {
      const platform = platformNames[os] ?? os;
      el("about-version").textContent = `Version ${version} · ${platform} · ${arch}`;
      issue.searchParams.set("body", `MarkDownly ${version}\nPlatform ${platform} (${arch})\n\nWhat happened?\n\nSteps to reproduce\n\nWhat did you expect?\n`);
      bug.href = issue.href;
    }).catch(() => {});
  } else {
    checkButton.hidden = true;
    status.textContent = "Updates are available in the desktop app.";
  }

  async function readStars() {
    if (fetchedStars) return;
    fetchedStars = true;
    try {
      const response = await fetch("https://api.github.com/repos/" + repository, {
        credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error();
      const data: { stargazers_count?: number } = await response.json();
      if (typeof data.stargazers_count === "number") {
        stars.textContent = `Star on GitHub · ${data.stargazers_count.toLocaleString()}`;
      }
    } catch {
      fetchedStars = false;
    }
  }

  function showUpdate() {
    installButton.hidden = !update;
    notes.textContent = update?.body?.trim() ?? "";
    notes.hidden = !notes.textContent;
    status.textContent = update ? `MarkDownly ${update.version} is available.` : "MarkDownly is up to date.";
  }

  async function checkForUpdates(background = false) {
    if (!native || checking || installing) return;
    checking = true;
    checkButton.disabled = installButton.disabled = true;
    status.textContent = "Checking for updates…";
    try {
      const { check } = await import("@tauri-apps/plugin-updater");
      const result = await check({ timeout: 12000 });
      if (update) void update.close().catch(() => {});
      update = result;
      showUpdate();
      if (update && background) announce(`MarkDownly ${update.version} is available in About.`);
    } catch {
      if (update) showUpdate();
      else status.textContent = "The update feed is unavailable. Try again later.";
    } finally {
      checking = false;
      checkButton.disabled = installButton.disabled = false;
    }
  }

  open.addEventListener("click", () => {
    if (document.querySelector("dialog[open]")) return;
    dialog.showModal();
    void readStars();
  });
  dialog.addEventListener("cancel", event => { if (installing) event.preventDefault(); });
  checkButton.addEventListener("click", () => void checkForUpdates());
  installButton.addEventListener("click", async () => {
    const selected = update;
    if (!selected || checking || installing) return;
    installing = true;
    close.disabled = checkButton.disabled = installButton.disabled = true;
    status.textContent = "Downloading update…";
    try {
      let total = 0;
      let received = 0;
      await selected.download(event => {
        if (event.event === "Started") total = event.data.contentLength ?? 0;
        if (event.event !== "Progress") return;
        received += event.data.chunkLength;
        if (total) status.textContent = `Downloading update… ${Math.min(100, Math.round(received * 100 / total))}%`;
      }, { timeout: 120000 });
      status.textContent = "Update downloaded.";
      const applied = await installWhenReady(async () => {
        status.textContent = "Installing update…";
        await selected.install();
        const { relaunch } = await import("@tauri-apps/plugin-process");
        await relaunch();
      });
      if (!applied) status.textContent = "Update postponed.";
    } catch {
      status.textContent = "The update could not be installed. Try again later.";
    } finally {
      installing = false;
      close.disabled = checkButton.disabled = installButton.disabled = false;
    }
  });

  if (native) window.setTimeout(() => {
    try {
      if (Date.now() - Number(localStorage.getItem(lastCheckKey) ?? "0") < 86400000) return;
      localStorage.setItem(lastCheckKey, String(Date.now()));
    } catch {
      // Automatic checks can still run when local storage is unavailable.
    }
    void checkForUpdates(true);
  }, 6000);
  return { checkForUpdates };
}

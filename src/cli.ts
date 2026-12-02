#!/usr/bin/env node
/** aoa — bug-first CLI entry point. Wires commands to modules; no business logic here. */
import { Command } from "commander";
import { loadConfig } from "./config.js";
import { syncKb } from "./kb/kb-sync.js";
import { searchKb } from "./kb/kb-search.js";
import { predictForPr } from "./predict.js";
import { installSignalCleanupHandlers } from "./process-cleanup-registry.js";
import { verifyForPr } from "./verify.js";

const program = new Command();
program.name("aoa").description("army-of-ants: predict bugs per PR, verify them after merge").version("0.1.0");
program.option("-c, --config <file>", "config file", "army-of-ants.yml");

const cfg = () => loadConfig(program.opts().config);

const kb = program.command("kb").description("knowledge base");
kb.command("sync")
  .description("mirror all KB sources and (re)index changed files")
  .action(async () => {
    const r = await syncKb(cfg());
    console.log(JSON.stringify(r, null, 2));
  });
kb.command("search <query>")
  .option("-k <n>", "results", "8")
  .action(async (query: string, o: { k: string }) => {
    for (const h of await searchKb(cfg(), query, Number(o.k)))
      console.log(`${h.score.toFixed(3)}  ${h.file}:${h.startLine}-${h.endLine}`);
  });

program
  .command("predict <pr>")
  .description("predict bugs for a PR (URL or owner/repo#num); posts PR comment + issues")
  .option("--dry-run", "print bugs without touching GitHub")
  .action(async (pr: string, o: { dryRun?: boolean }) => {
    await predictForPr(cfg(), pr, { dryRun: !!o.dryRun });
  });

program
  .command("verify <pr>")
  .description("verify predicted bugs of a merged PR against deployed services")
  .option("--dry-run", "print verdicts without touching GitHub")
  .option("--allow-unmerged", "verify even if the PR is not merged")
  .action(async (pr: string, o: { dryRun?: boolean; allowUnmerged?: boolean }) => {
    await verifyForPr(cfg(), pr, { dryRun: !!o.dryRun, allowUnmerged: !!o.allowUnmerged });
  });

// Signals run the registered cleanups (temp dirs, detached claude groups), then exit 130/143/129.
installSignalCleanupHandlers();

// exitCode instead of process.exit: pending cleanups and stderr writes finish before exiting.
program.parseAsync().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});

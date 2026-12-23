// Starting the night by itself: Task Scheduler on Windows, crontab lines elsewhere. SPEC.md section 22.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execCommand, system32, type System } from "./awake.ts";

export const NIGHT_TASK = "GraveyardShift-Night";
export const RESUME_TASK = "GraveyardShift-Resume";

export interface ScheduleRequest {
  /** Where the night runs: the folder with graveyard.config.json. */
  rootDir: string;
  /** HH:MM */
  at: string;
  until: string;
  /** The --config given to install, so that the tasks use it too. */
  config?: string;
  now?: () => number;
}

const nightArgs = ({ until, config }: ScheduleRequest, resume: boolean) => [
  "night",
  ...(resume ? ["--resume-only"] : []),
  "--until",
  until,
  ...(config === undefined ? [] : ["--config", config]),
];

const CLI = path.join(import.meta.dirname, "cli.ts");

const escapeXml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/**
 * A task definition rather than /TR, which cannot set the working folder, and whose defaults do
 * not start a task on battery and end it after three days.
 */
function taskXml(request: ScheduleRequest, user: string, resume: boolean): string {
  const today = new Date(request.now?.() ?? Date.now());
  const two = (n: number) => String(n).padStart(2, "0");
  const date = `${today.getFullYear()}-${two(today.getMonth() + 1)}-${two(today.getDate())}`;
  const trigger = resume
    ? `<LogonTrigger><Enabled>true</Enabled><UserId>${escapeXml(user)}</UserId></LogonTrigger>`
    : `<CalendarTrigger><StartBoundary>${date}T${request.at}:00</StartBoundary><Enabled>true</Enabled>` +
      "<ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay></CalendarTrigger>";
  const quoted = (word: string) => (/[\s"]/.test(word) ? `"${word}"` : word);
  const args = [`"${CLI}"`, ...nightArgs(request, resume).map(quoted)].join(" ");
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Graveyard Shift: ${resume ? "resume an unfinished night at logon" : "the nightly run"}</Description></RegistrationInfo>
  <Triggers>${trigger}</Triggers>
  <Principals>
    <Principal id="Author"><UserId>${escapeXml(user)}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${escapeXml(process.execPath)}</Command>
      <Arguments>${escapeXml(args)}</Arguments>
      <WorkingDirectory>${escapeXml(request.rootDir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

/** The two crontab lines. In cron a % ends the command, and the words go through a shell. */
export function cronLines(request: ScheduleRequest): string[] {
  const quoted = (word: string) => `'${word.replaceAll("'", "'\\''").replaceAll("%", "\\%")}'`;
  const command = (resume: boolean) =>
    `cd ${quoted(request.rootDir)} && ${[process.execPath, CLI, ...nightArgs(request, resume)].map(quoted).join(" ")}`;
  const [hours, minutes] = request.at.split(":").map(Number);
  return [`${minutes} ${hours} * * * ${command(false)}`, `@reboot ${command(true)}`];
}

/** Returns what to tell the user. */
export async function installSchedule(request: ScheduleRequest, system: System = {}): Promise<string[]> {
  const { platform = process.platform, env = process.env, exec = execCommand } = system;
  if (platform !== "win32") {
    return ["Add these two lines with `crontab -e` (nothing was changed):", ...cronLines(request)];
  }
  if (!env.USERNAME) throw new Error("USERNAME is not set: the tasks need the user to run as");
  const user = env.USERDOMAIN ? `${env.USERDOMAIN}\\${env.USERNAME}` : env.USERNAME;
  const dir = mkdtempSync(path.join(tmpdir(), "graveyard-task-"));
  try {
    for (const [name, resume] of [[NIGHT_TASK, false], [RESUME_TASK, true]] as const) {
      const file = path.join(dir, `${name}.xml`);
      writeFileSync(file, `\uFEFF${taskXml(request, user, resume)}`, "utf16le");
      const run = await exec(system32("schtasks.exe", env), ["/Create", "/TN", name, "/XML", file, "/F"]);
      if (run.exitCode !== 0) throw new Error(`schtasks could not create ${name}: ${run.output.trim()}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return [
    `Installed ${NIGHT_TASK}: every day at ${request.at}, until ${request.until}.`,
    `Installed ${RESUME_TASK}: at logon, resumes an unfinished night inside its window.`,
  ];
}

export async function removeSchedule(system: System = {}): Promise<string[]> {
  const { platform = process.platform, env = process.env, exec = execCommand } = system;
  if (platform !== "win32") {
    return ["Remove the two Graveyard Shift lines with `crontab -e` (nothing was changed)."];
  }
  const schtasks = system32("schtasks.exe", env);
  const lines: string[] = [];
  for (const name of [NIGHT_TASK, RESUME_TASK]) {
    const run = await exec(schtasks, ["/Delete", "/TN", name, "/F"]);
    if (run.exitCode === 0) lines.push(`Removed ${name}.`);
    else if ((await exec(schtasks, ["/Query", "/TN", name])).exitCode !== 0) lines.push(`${name} was not installed.`);
    else throw new Error(`schtasks could not remove ${name}: ${run.output.trim()}`);
  }
  return lines;
}

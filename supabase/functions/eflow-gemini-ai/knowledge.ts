/**
 * Port of server/help_assistant/knowledge.py + grounding.py for serverless Help Assistant.
 * Role-filtered Markdown retrieval; zero local server dependency.
 */

export const HELP_NOTICE =
  "AI can make mistakes. Verify important details in eFlow before acting.";
export const HELP_UNKNOWN =
  "I cannot confirm that from the eFlow guidance and records available to you. Please check the relevant screen or ask your Head.";
export const HELP_OFF_TOPIC =
  "I can help with eFlow workflows and project records you can access. Please ask a question about eFlow.";

const DOMAIN_RE =
  /\b(eflow|tasks?|subtasks?|projects?|offices?|budgets?|funding|funds?|cash|petty|settlement|journal|reviews?|reviewers?|approvals?|evidence|assign(?:ed|ment|ments)?|owners?|leads?|contributors?|deadlines?|due|status(?:es)?|teams?|members?|invitations?|workflows?|archive[ds]?|archiving|progress|stalled|stuck|overdue|work|jobs?|people|permissions?|accounts?|login|pdf|imports?|settings|notifications?|departments?|employees?|budjets?|settle|liquidation|vouchers?|cheques?|receipts?|approve|approved|approvers?|subitems?|blocked|dependenc(?:y|ies)|prerequisites?|milestones?|gantt|kanban|calendar|fiscal|accounting|transcription|dictation|microphones?|reports?|audit|favorites?|activation|publish|publishing|publication|backup|restore|gemini|ai)\b/i;

const EXTRA_WORDS = new Set([
  "settlement", "liquidate", "advance", "speech", "synthesis", "pause", "resume",
  "group", "groups", "delete", "reopen", "reopening", "release", "tranche", "submit",
  "submission", "balance", "appropriation", "dashboard", "column", "columns", "invite",
  "microphone", "transcribe",
]);

const FOLLOWUP_RE =
  /^(why(?: is (?:it|that|this))?|what (?:next|about (?:it|that|this)|does that mean)|tell me more|where is (?:it|that|this)|and then|who (?:is )?(?:responsible|assigned|reviewing)|how (?:do i|can i) (?:fix|do) (?:it|that|this))[?.! ]*$/i;

const GREETING_RE = /^(hi|hello|help|help me|what can you do)[?.! ]*$/i;

const STOP_WORDS = new Set(
  "the this that with from have does what about can how and for you why who where when which are was has had its your into then do is it to an of on in my me be i a as at by or we please tell explain show need want".split(
    " ",
  ),
);

const ALIAS_GROUPS: Record<string, string> = {
  budget: "budgets budjet budjets budgeting money funding funds fund",
  task: "tasks work jobs job",
  subtask: "subtasks subitem subitems",
  project: "projects",
  office: "offices department departments dept",
  member: "members employee employees colleague colleagues staff",
  invite: "invites invitation invitations invited inviting",
  approve: "approval approvals approved approving approver approvers",
  review: "reviews reviewer reviewers reviewing reviewed",
  settlement: "settlements settle settled settling liquidation liquidations liquidate",
  archive: "archived archiving archives",
  delete: "deleted deleting deletion remove removed",
  assign: "assignment assignments assigned assigning staffing",
  receipt: "receipts",
  release: "releases released releasing disburse disbursement",
  account: "accounts",
  complete: "completed completion completing",
  reject: "rejected rejection decline declined",
  return: "returned returns",
  stalled: "stall stuck blocked blocker blockers",
  permission: "permissions access",
  dependency: "dependencies prerequisite prerequisites",
  schedule: "scheduled scheduling dates date timeline",
  notification: "notifications alerts alert",
  report: "reports reporting",
  workflow: "workflows process processes",
  head: "heads leadership",
  publish: "publishing published publication",
  microphone: "mic microphones",
  transcribe: "transcription dictation dictate",
};

const ALIASES = new Map<string, string>();
for (const [canonical, rawVariants] of Object.entries(ALIAS_GROUPS)) {
  for (const variant of rawVariants.split(" ")) {
    ALIASES.set(variant, canonical);
  }
}

export function extractWords(text: string): Set<string> {
  const matches = text.toLowerCase().match(/[a-z][a-z0-9]+/g) || [];
  const out = new Set<string>();
  for (const word of matches) {
    if (!STOP_WORDS.has(word)) {
      out.add(ALIASES.get(word) || word);
    }
  }
  return out;
}

function hasTopic(question: string): boolean {
  if (DOMAIN_RE.test(question)) return true;
  for (const word of extractWords(question)) {
    if (EXTRA_WORDS.has(word)) return true;
  }
  return false;
}

export function isSystemQuestion(question: string, history: string[] = []): boolean {
  const trimmed = question.trim();
  if (GREETING_RE.test(trimmed) || hasTopic(trimmed)) return true;
  return Boolean(history.length && FOLLOWUP_RE.test(trimmed) && hasTopic(history[history.length - 1]));
}

export function buildKnowledgeQuery(question: string, history: string[] = []): string {
  const trimmed = question.trim();
  if (GREETING_RE.test(trimmed)) return "eflow assistant capabilities";
  if (history.length && FOLLOWUP_RE.test(trimmed)) {
    return `${trimmed} ${history[history.length - 1]}`;
  }
  return trimmed;
}

export interface HelpFact {
  id: string;
  title: string;
  text: string;
  kind: "guide" | "project" | "task";
  projectId?: string;
  taskId?: string;
  version?: string | null;
}

interface GuideSection {
  key: string;
  title: string;
  roles: Set<string>;
  tags: Set<string>;
  facts: string[];
  intents: Set<string>[];
}

export const KNOWLEDGE_VERSION = "2026-10-23";

const RAW_EFLOW_KNOWLEDGE = `
## overview | What eFlow does and what the assistant can explain | head,member,accounting_staff,admin
Keywords: capabilities introduction help getting started system assistant navigation
- eFlow organizes office projects, tasks, people, schedules, reviews and the associated budget and cash workflow. Start in My Work for assignments, Workspaces for office/project work, or Inbox for available decisions and updates.
- The assistant explains workflows and can discuss visible task blockers when you select a project. It is read only: it cannot assign people, approve work, send invitations, release money or change records for you.
- Answers use this workflow guide and records available to your account. AI can be wrong; verify important decisions in the relevant eFlow screen.

## navigation | Find pages, projects and views | head,member,accounting_staff
Keywords: where sidebar home overview dashboard favorites favourites search all projects
- Open Workspaces, then All projects, to search projects available to your account. Use the sidebar project name or Open project to enter its workspace. Favorites gives quick access to starred projects.
- Main table is the detailed project work list. Board, Gantt, Calendar, Project Dashboard and Offices show other views of the same project; changing views does not create duplicate tasks.
- Workspace Overview summarizes office work. My Work is personal, while Inbox contains relevant requests and updates. A missing destination can reflect role or access rather than an empty project.

## projects | Projects and project setup | head,member,accounting_staff
Keywords: create new project planning lead office project lead setup activation activate readiness
- Use All projects and Create project, or the available New action, to create a project. Review its name, responsible office, project lead and dates, then add people and delivery tasks.
- For a planning project, the appointed Head opens Setup & activation. Review work plan, schedule and budget checks, then resolve the displayed task, office and staffing blockers before confirming activation.
- Setup is a closable modal with confirmed checks separated from remaining actions. Active projects do not need a redundant activation button; later material changes can still require current review.

## columns | Use every Main table column | head,member,accounting_staff
Keywords: columns table owner status priority budget estimated hours dependencies timeline add column filters
- Columns or Add column controls optional fields such as Office, estimated hours, dependencies and Budget. Search and filters affect what is shown; they do not delete saved work.
- Owner identifies lead and contributors. Status records the work state, dates schedule it, priority expresses urgency, and estimated hours describes planned effort. A date or priority alone is not approval or completion.
- Dependencies link prerequisite work. Budget opens the task's actual funding allocation; an amount shown as from plan is planning information rather than authorized funding.

## groups | Task groups and deleting a group | head,member,accounting_staff
Keywords: group default empty to do delete group remove collapse expand
- Groups organize project rows. Use New group, the group menu and disclosure arrow to add, manage, collapse or expand them.
- An empty default group is not mandatory. Import can remove empty defaults while retaining defaults that contain work. Deleting a group must not bypass active-task or financial-history protections.
- Before deleting a populated group, inspect the confirmation and affected tasks. Started, reviewed, archived or financially linked work can need a different permitted action; the displayed server blocker is authoritative.

## tasks | Task status, leads and execution | head,member,accounting_staff
Keywords: task status progress not started in progress stuck changes requested for review completed
- Open a task in Main table or My Work to inspect its lead, contributors, office, dates, required result, evidence and dependencies before starting.
- In progress means work is being carried out. Stuck or changes requested calls for a blocker or feedback check. For review means it awaits the configured reviewer, not that it is already completed.
- Progress and status follow permitted execution/review actions. Updating a percentage, attaching a file or setting a date does not bypass submission, financial clearance or completion requirements.

## subtasks | Subtasks, subitems and parent completion | head,member,accounting_staff
Keywords: subtask subitem child hierarchy evidence parent task approval review
- Expand the task disclosure arrow to see subitems, or open task details to inspect the hierarchy. Add subitem or child work requires current branch-management permission.
- A subtask assignee records progress and submits the required completion note and evidence to the assigned reviewer. Finishing execution is different from receiving approval.
- Parent completion can wait for child approvals, dependencies or financial clearance. Open the blocked child item and resolve its next action instead of changing the parent status as a shortcut.

## reviews | Evidence, submission and requesting changes | head,member,accounting_staff
Keywords: submit evidence completion note attachments reviewer approve review resubmit changes requested
- Before Submit for review, check completion requirements, add the required completion note and supporting evidence, and resolve prerequisite or cash-clearance blockers.
- The authorized reviewer examines results and evidence, then approves or requests changes through the review action. Ownership, project membership and review authority are separate.
- When changes are requested, read the feedback, correct work and evidence, then resubmit. A previous submission or AI statement does not approve the revised work.

## dependencies | Dependencies and prerequisite blockers | head,member,accounting_staff
Keywords: dependency prerequisite blocked sequence cannot start parent waiting
- Open Dependencies or task details to see prerequisite work. A dependency is a saved work relationship, not simply an earlier date on the calendar.
- If a prerequisite is unfinished, open it, inspect the assignee and review state, and resolve its permitted next action. Do not delete dependency links just to bypass approval requirements.
- The assistant can only explain dependencies visible to your account. An unavailable prerequisite may need the authorized project or office manager to inspect it.

## schedule | Project dates, due dates and schedule views | head,member,accounting_staff
Keywords: dates schedule due deadline gantt calendar timeline overdue manual order sort
- Set project start and end dates through the available project-dates or timeline action. Review task timelines separately; valid project dates do not automatically set every task deadline.
- Use Gantt for time relationships and Calendar for dated work. Check the saved date, dependency and status before moving work or interpreting an overdue badge.
- Displayed dates follow application calendar rules, including Manila financial dates. Changing a task date does not settle its cash or approve its work.

## stalled | Why a project is stalled and who needs follow-up | head,member,accounting_staff
Keywords: stalled stuck overdue delayed waiting blocker who has not done job unfinished responsible
- A project may wait on unassigned tasks, unfinished prerequisites, requested changes, missing evidence, pending review, financial clearance or required office participation.
- Inspect the task's next action first. For review usually needs the authorized reviewer; unassigned work needs staffing; requested changes need the recorded feedback addressed.
- An overdue date or named lead identifies a recorded follow-up, not proof of poor effort. Missing updates and restricted records can hide important context.
- Select the project in Help before asking which tasks need follow-up. The assistant reads visible unarchived work and recorded blockers, not private HR data or employee effort.

## budget | Does setting a task Budget consume Office Budget? | head,member,accounting_staff
Intents: planning estimate; budget estimate; budget reserve
Keywords: budget budjet task amount estimate from plan reserve deduct eat money committed allocation authorize
- Click Budget or Set budget for the task in Main table. The appointed Head of the responsible office needs a saved, locked annual Office Budget before authorizing funding.
- Select real annual accounts, enter approved amounts and the reason or authority reference, then confirm Authorize work funding. Successful authorization reserves that amount from Office Budget once and creates approved task funding.
- Authorized task funding is already reserved. Petty-cash requests or releases against it do not reserve the annual amount again. Funding changes remain in Office Budget to keep requests, receipts and audit history reconciled.
- A PDF or draft amount, including a number labelled from plan, is not funding authorization. Check the approved allocation and ledger; typing a planning estimate alone does not charge Office Budget.

## annual_budget | Configure annual Office Budget and fiscal year | head,member,accounting_staff
Intents: annual budget; fiscal budget
Keywords: annual appropriation section account partition fiscal year lock save budget setup annual authority
- Open Office Budget for the correct office and fiscal year. Build annual sections/accounts, review totals and cash limits, save the draft, then use the authorized lock action before funding work.
- Annual setup includes the office petty cash revolving fund cap, per-receipt limits, liquidation due days and permitted override settings. Saved limits constrain later cash actions; they are not decorative fields.
- Locked or closed years have stricter editing rules. Use the permitted adjustment action and reason where available, rather than replacing a budget to hide a commitment or bypass a year guard.

## budget_position | Available budget, commitments and cash returns | head,member,accounting_staff
Keywords: remaining balance spent available appropriation commitment outstanding advance returned cash double counting
- Office Budget separates annual authority, commitments, cash released, unsettled advances, actual spending and returned cash. These are stages of the same funding, not separate amounts to add together as expenditure.
- For example, 10,000 pesos of available annual authority with 3,000 committed leaves 7,000 for new commitments. Settling a 500-peso advance as 400 spent and 100 returned does not release the unused commitment.
- Returned cash clears an advance; it does not decommit project funding. Check authoritative remaining appropriation and allocation balances instead of calculating availability from spending alone.

## cash | Request petty cash from a funded task | head,member,accounting_staff
Intents: request cash
Keywords: petty cash request amount purpose recipient funded task financial actions advance
- Open the eligible task's financial or Funding actions and choose Request petty cash. Provide the purpose, amount, recipient and required supporting information. The request uses current authorized task funding.
- The server checks the remaining task pool and applicable office, fiscal-year, recipient and cash limits. Membership alone does not grant request, approval, release or settlement permission.
- A submitted request waits for its required decision and release scheduling. A request, reservation or approval message is not proof that cash was already released.

## cash_rejection | Reject, correct and re-request petty cash | head,member,accounting_staff
Intents: reject cash; reject request cash; resubmit cash; resubmit request cash
Keywords: cash rejected rejection resubmit returned revise re request resubmission decline cancel delete
- If cash is rejected or returned, open the recorded feedback, correct the purpose, amount or supporting information, then use the available revision or resubmission action.
- Rejection does not authorize release. Check the saved request state and pool before requesting again; a duplicate request is not the same as correcting a rejected one.
- Cancel or delete only in permitted states. Released advances, settlements and audit records follow the financial workflow rather than being erased to start again.

## cash_release | Voucher and cash release schedules | head,member,accounting_staff
Keywords: voucher cash releases accounting tranche cheque check release daily limit scheduled future due override
- Authorized Accounting staff use Voucher & Cash Releases to inspect approved requests, voucher details and scheduled tranches. Verify recipient, remaining amount and permitted release date before confirming.
- Releases are checked against current authority, calendar, daily and request limits. A future scheduled tranche is not already cash in the recipient's hands.
- An available schedule override requires the permitted actor, selected tranche and audited reason. It changes release timing, not unrelated approval or posting authority.

## settlement | Liquidation, receipts and unused cash | head,member,accounting_staff
Intents: settlement; liquidation
Keywords: liquidation settlement receipt actual expense unused money cash returned late overdue advance
- After using released cash, submit liquidation or settlement with actual expenses, required receipts and returned unused cash. Explain discrepancies and provide supporting details.
- The authorized reviewer checks the current package. Accounting settlement/posting is separate from merely uploading receipts; an outstanding advance is not verified actual spending.
- If receipt limits, lateness, missing documents or unresolved amounts block settlement, follow the displayed authorized correction or escalation. Do not invent approval or overwrite a posted entry.

## independent_review | Conflicted Accounting review and independent leadership | head,member,accounting_staff
Intents: independent review; conflicted accounting; conflict accounting
Keywords: conflict accounting officer own request recipient lead independent head assistant review settle post journal
- Accounting involvement as requester, recipient or relevant task lead can require the named independent leadership review shown for the current package.
- An eligible appointed Head or Assistant can review the assigned package, including from Inbox where provided. That review does not grant general Accounting browsing, settlement or journal-posting permission.
- An authorized independent Accounting Officer settles/posts after required review. If no eligible reviewer or poster exists, escalate; do not self-approve or promote another user as a shortcut.

## journal | General Journal and financial audit history | head,member,accounting_staff
Keywords: general journal debit credit posting memo account balance immutable audit trail correction
- Authorized Accounting users open General Journal, choose office and fiscal year, and open an entry to inspect posting metadata, memo, all accounts, debit/credit totals and record references.
- Posted entries are financial history. Changing a task, deleting a request or asking AI to correct an entry does not edit that history; use an authorized balanced correction where available.
- Full entries can include lines outside the workspace filter. Read both debit and credit and the complete totals before concluding an entry is unbalanced.

## people | Project members versus task assignment | head,member,accounting_staff
Keywords: add people project team selected checkboxes membership lead contributor choose people roles
- Add people manages project team access. A checked project member is not automatically the lead of every task; task lead and contributors are saved separately.
- Use Choose people on a task to inspect lead and contributors, then save the permitted team change. A contributor helps deliver work without automatically becoming its reviewer or manager.
- Project participation does not create permanent office membership or promote an employee to a permanent system Head.

## auto_assignment | AI auto-assign and eligible people | head,member,accounting_staff
Keywords: ai auto assign automatically choose team qwen gemini laya skills workload membership available candidates
- Use AI auto-assign for eligible unassigned work. The task assignment path proposes lead and contributors using confirmed professional profiles, workload balance, and validation before saving the team.
- Eligible people can be enrolled in the project during an authorized assignment; AI is not limited to names already checked in Add people. It cannot pick arbitrary accounts outside the confirmed staffing rules or invent staff.
- Check saved lead, contributors and project membership. When an office has nobody eligible or available, resolve Needs people by adding or inviting the appropriate participant rather than assuming AI assigned someone.

## offices | Lead and participating offices | head,member,accounting_staff
Keywords: offices office tab lead participating observer responsibility blank check office name needs people contact
- In Offices, inspect the lead office, other relationships, participation status and selected members. Adding an office entry is different from an invited person accepting project access.
- An imported office can have no contact or joined members. Check office name or Needs people calls for manual identity review and staffing; import does not silently send invitations.
- A budget funder is not automatically a participating office. Relevant LGU Offices is a broad label to clarify, not a literal office name to create.

## invitations | Project invitations and permanent office membership | head,member,accounting_staff
Keywords: invite representative head employee temporary guest project access pending sent joined accepted email
- For project invitations, choose the appropriate relationship, such as office representative or office employee, and inspect sent, pending or joined status. Sending an invitation remains a manual authorized action.
- Another office's Head is not always required for an invited employee to participate directly. The project relationship controls project scope and must not permanently promote the participant to system Head.
- Office Team handles permanent office members/invitations; project participation is project-specific. Check which invitation screen you are using before assuming permanent office access.

## pdf | Import a proposal PDF into an existing project | head,member,accounting_staff
Keywords: import pdf document groups tasks budgets office extraction checkbox batch retry resume source count
- The Head can use Import PDF beside Add people. Choose the schedule start and whether to add extracted offices, select the PDF, and follow the processing modal while it builds the project table.
- Review extracted groups, task count, schedules, priorities, budget planning amounts, staffing and source totals. Source funding labels do not themselves authorize Office Budget commitments.
- The office checkbox controls adding extracted office entries; they can still need identity and people checks. Use a failed import's saved batch retry/resume instead of starting duplicate imports.

## proposals | Saved work plans and proposal drafts | head,member,accounting_staff
Keywords: saved work plans proposal review draft proposal create work plan
- Work plan drafts hold proposed structure, offices, tasks, people, schedules and budgets before operational publication. Correct and save the draft before asking offices to approve it.
- Within-office and interdepartmental plans have different participation checks. An office-only proposal does not require another office merely to satisfy a generic collaboration step.
- Creating/importing a saved draft is not publishing operational work or reserving approved annual funding.

## participation | Office participation approvals and proposal changes | head,member,accounting_staff
Keywords: proposal participation approval review governance office decline request updates resend revision
- For plans requiring other offices, the lead sends participation requests for the saved current plan. Each required office examines responsibilities, staffing and scope before deciding.
- When updates are requested, correct and save the plan, then resend required approvals. A previous approval may not cover material changes to the revised plan.
- Participation approval does not automatically publish a proposal, complete tasks or authorize cash. Inspect publication and financial checks separately.

## publication | Publish a proposal and reserve approved budgets | head,member,accounting_staff
Intents: publish budget; publish draft
Keywords: publish publication approved plan operational allocations commitment draft not consume funds
- After required plan, participation and budget checks pass, the owning/lead office confirms publication. Publication creates operational projects, tasks and member assignments for that saved plan.
- Drafts do not consume funds. Publishing a funded proposal reserves its approved task budgets once and creates operational allocations shown in Office Budget.
- Direct funding of manual/imported project tasks instead uses Set budget and Authorize work funding. In either path, check approved allocations rather than counting a planning amount as cash spent.

## completion | Complete a project and resolve blockers | head,member,accounting_staff
Keywords: completion requirements mark project complete done all tasks financial governance blocker
- Open Completion requirements or Mark project complete to inspect unfinished work, required reviews, evidence, financial clearance and governance checks.
- Finish/review required work, resolve displayed financial blockers and obtain current required decisions before confirming completion. A dashboard percentage alone does not complete a project.
- Project completion is a separate confirmed action. Open and resolve the exact task, financial record or office check listed by a blocker.

## archive | Archive a project and retain unused funding | head,member,accounting_staff
Keywords: archive archived unused commitment retained funding return cash release decommit history
- Use the available Archive action for eligible completed work and provide the reason. Archived records remain for reference and audit; archive is not permanent deletion.
- Archiving retains funding commitments, including unused funding. Returned cash clears advances but does not automatically release committed annual authority.
- Inspect permitted audited actions in Office Budget for funding changes. Do not assume restoring, deleting or archiving a project decommits its money.

## reopening | Reopen work and dependent reviews | head,member,accounting_staff
Keywords: reopen reopening completed prerequisite downstream approved submitted dependency delete
- A completed prerequisite cannot simply lose completion or be deleted while live dependent work is submitted/completed under the dependent-work guard.
- Inspect the dependent task and its review state. Reopen or correct dependent work through its authorized workflow first, then retry the permitted prerequisite action.
- Reopening does not authorize erasing reviewed submissions, posted journals or financial evidence. Retain history and use current review decisions for revised work.

## deletion | Permanently delete projects or tasks | head,member,accounting_staff
Keywords: delete project permanently confirmation reason current work access required deleted history links
- Open the project/task More actions menu and inspect the deletion confirmation. Permanent project deletion requires the displayed reason and typed name where requested.
- The server checks current operational access and linked work. A Head label alone does not prove the required current office appointment and project permission.
- Deleting a project does not erase existing task or financial audit history. Read which records/links the confirmation affects; use archive when retained reference is intended.

## inbox | Inbox, needs action and notifications | head,member,accounting_staff
Keywords: inbox notification needs action updates follow up pending approval decision bell
- Open Inbox or the notification bell for updates and items needing action. Follow the linked task, project or financial package and inspect its current status before deciding.
- A notification is a pointer, not the current permission or decision. Its destination can show an item was already resolved, changed or is no longer accessible.
- Assigned independent financial reviews can appear in Inbox for an eligible appointed reviewer. That assignment does not grant general settlement or journal-posting authority.

## team_supervision | Office Team, Team Supervision and Team Intelligence | head,member,accounting_staff
Keywords: office team supervision intelligence workload skills staff permanent members invitations search roles
- Office Team lists permanent account members and office invitations. Search and role/status filters help distinguish active members from pending invitations.
- Team Supervision and Team Intelligence support authorized inspection of people, assignments, skills and workload. Check current work and recorded availability before assigning more tasks.
- Add people is a separate project list. An Office Team member may still need authorized project enrollment before being selected for that project's work.

## access | Roles, office appointments and access problems | head,member,accounting_staff,admin
Keywords: permission unavailable current work access head member accounting staff admin identity role appointed
- Actions depend on canonical account role, active state, office appointment, project participation and the record involved. A visible page or job title is not blanket write permission.
- Head, employee and Accounting responsibilities differ. A project representative is not a permanent Head; independent review approval is not permission to settle or post journals.
- For an unavailable action, read the reason, verify office/project selection, and ask the appropriate appointed Head or administrator to resolve access. Do not bypass restrictions from another screen.

## administration | Administrator account and system management | admin
Keywords: admin all users locked out accounts role defaults user access account audit settings backup export ai engine gemini
- Administrator destinations include All Users, Locked out accounts, Role Defaults, User Access, Account Audit, System & Maintenance (including AI Engine), and Backup & Export where current permissions enable them.
- Use System & Maintenance → AI Engine to toggle between Google Gemini API (cloud, no local server required) and Local AI Server, test the API key, or check daily Free-Tier quota usage.
- Administration does not bypass operational project access or authorize ordinary execution, cash release, settlement or posting.

## reports | Reports, dashboard counts and financial scope | head,member,accounting_staff
Keywords: report export dashboard progress percentage office year filters counts totals
- Reports and project/office dashboards show records available to your account. Check office, project, dates, fiscal year and status filters before comparing totals.
- Filtered lists can omit archived, deleted or inaccessible work. The assistant's visible task count is not a promise that it can read every organizational record.
- Check financial totals against the authoritative ledger and full journal entry. Commitments and cash releases are not separate expenditure to add together.

## voice_help | Typed Help and microphone dictation | head,member,accounting_staff,admin
Keywords: help assistant question sources choose project microphone dictate editable draft send
- Open Help, then Talk to eFlow AI. Choose eFlow workflows for instructions or an accessible project for recorded task blockers; inspect sources and verify important details.
- The microphone beside Send fills an editable draft. Speak, press it again to finish, correct the words, then press Send. Dictation alone does not submit the question.
- Live office budget balances, transactions, HR documents and private evidence contents are not currently queried by Help. The assistant explains their workflows and only discusses the live project/task facts it actually receives.

## live_voice | eFlow Live, Pause, Interrupt and End | head,member,accounting_staff,admin
Intents: pause speech; pause synthesis; pause microphone
Keywords: eflow live start conversation pause resume mute synthesis speaking interrupt end back chat
- Choose eFlow Live at the top of Help for hands-free conversation. Speak in English and pause after the question so the turn can be transcribed, answered and read aloud.
- Pause pauses microphone input only; an accepted question, synthesis and playback continue. Resume re-enables listening after the reply. Interrupt or Stop reply cancels the reply; End returns to chat and closes the microphone.

## help_limits | Knowledge scope, updates and current records | head,member,accounting_staff,admin
Keywords: knowledge markdown guide facts sources version learn read system only limitations read only
- Help reads versioned Markdown workflow passages and selects relevant permitted sources for each question.
- The guide describes workflows; live project/task answers use the caller's visible records.
- If guidance and visible records do not answer a question, the assistant should say it cannot confirm it. It must not invent staff, balances, approvals, contacts or actions it performed.
`;

const PARSED_SECTIONS: GuideSection[] = (() => {
  const sections: GuideSection[] = [];
  for (const chunk of RAW_EFLOW_KNOWLEDGE.split("\n## ").slice(1)) {
    const nl = chunk.indexOf("\n");
    if (nl < 0) continue;
    const heading = chunk.slice(0, nl);
    const body = chunk.slice(nl + 1);
    const pieces = heading.split("|").map((p) => p.trim());
    if (pieces.length !== 3) continue;
    const [key, title, rolesRaw] = pieces;
    const roles = new Set(rolesRaw.split(",").map((r) => r.trim()).filter(Boolean));
    const lines = body
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("<!--"));
    const tagsRaw = lines
      .filter((l) => l.startsWith("Keywords:"))
      .map((l) => l.slice(9))
      .join(" ");
    const intents: Set<string>[] = [];
    for (const line of lines.filter((l) => l.startsWith("Intents:"))) {
      for (const phrase of line.slice(8).split(";")) {
        const w = extractWords(phrase);
        if (w.size > 0) intents.push(w);
      }
    }
    const facts = lines
      .filter((l) => !l.startsWith("Keywords:") && !l.startsWith("Sources:") && !l.startsWith("Intents:"))
      .map((l) => (l.startsWith("- ") ? l.slice(2) : l));
    sections.push({
      key,
      title,
      roles,
      tags: extractWords(`${title} ${tagsRaw}`),
      facts,
      intents,
    });
  }
  return sections;
})();

export function retrieveGuides(question: string, role: string): HelpFact[] {
  const normalizedRole = role === "super_admin" ? "admin" : role;
  const query = extractWords(question);
  let eligible = PARSED_SECTIONS.filter((s) => s.roles.has(normalizedRole));

  const intentMatches: Array<{ size: number; key: string }> = [];
  for (const section of eligible) {
    for (const intent of section.intents) {
      let subset = true;
      for (const w of intent) {
        if (!query.has(w)) {
          subset = false;
          break;
        }
      }
      if (subset) intentMatches.push({ size: intent.size, key: section.key });
    }
  }
  if (intentMatches.length > 0) {
    const maxSize = Math.max(...intentMatches.map((m) => m.size));
    const selectedKeys = new Set(intentMatches.filter((m) => m.size === maxSize).map((m) => m.key));
    eligible = eligible.filter((s) => selectedKeys.has(s.key));
  }

  const docs: Array<{
    section: GuideSection;
    index: number;
    text: string;
    tokens: Set<string>;
  }> = [];
  const docFreq = new Map<string, number>();

  for (const section of eligible) {
    section.facts.forEach((text, index) => {
      const tokens = extractWords(text);
      docs.push({ section, index, text, tokens });
      const union = new Set([...tokens, ...section.tags]);
      for (const w of union) {
        docFreq.set(w, (docFreq.get(w) || 0) + 1);
      }
    });
  }

  const weights = new Map<string, number>();
  for (const w of query) {
    weights.set(w, Math.log(1 + docs.length / (1 + (docFreq.get(w) || 0))));
  }

  const ranked: Array<{ score: number; key: string; index: number; section: GuideSection; text: string }> = [];
  for (const doc of docs) {
    let matched = false;
    let score = 0;
    for (const w of query) {
      const inTag = doc.section.tags.has(w);
      const inText = doc.tokens.has(w);
      if (inTag || inText) {
        matched = true;
        const wt = weights.get(w) || 0;
        if (inTag) score += wt * 2;
        else score += wt;
        if (inText) score += wt;
      }
    }
    if (matched) {
      ranked.push({
        score,
        key: doc.section.key,
        index: doc.index,
        section: doc.section,
        text: doc.text,
      });
    }
  }

  ranked.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key) || a.index - b.index);

  const result: HelpFact[] = [];
  const perSection = new Map<string, number>();
  let usedChars = 0;
  for (const item of ranked) {
    const count = perSection.get(item.key) || 0;
    if (count >= 3 || usedChars + item.text.length > 3600) continue;
    perSection.set(item.key, count + 1);
    usedChars += item.text.length;
    result.push({
      id: `${item.key}:${item.index}`,
      title: item.section.title,
      text: item.text,
      kind: "guide",
    });
  }
  return result;
}

export function combineHelpFacts(live: HelpFact[], guideFacts: HelpFact[]): HelpFact[] {
  const result = [...live];
  let totalChars = result.reduce((sum, item) => sum + item.text.length, 0);
  for (const fact of guideFacts) {
    if (result.length >= 16 || totalChars + fact.text.length > 5200) break;
    result.push(fact);
    totalChars += fact.text.length;
  }
  return result;
}

export function buildGroundedHelpAnswer(
  rawContent: string,
  facts: HelpFact[],
  modelLabel: string,
  mode: "chat" | "live",
) {
  let selected: HelpFact[] = [];
  try {
    let clean = rawContent.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
    if (clean.startsWith("```")) {
      clean = clean.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
    }
    const jsonMatch = clean.match(/\{[\s\S]*\}/);
    const data = JSON.parse(jsonMatch ? jsonMatch[0] : clean) as { source_ids?: unknown };
    const ids = data?.source_ids;
    if (!Array.isArray(ids) || ids.length > 4 || ids.some((id) => typeof id !== "string")) {
      throw new Error("Invalid source_ids");
    }
    const known = new Map<string, HelpFact>();
    facts.forEach((fact, idx) => {
      known.set(mode === "live" ? String(idx) : fact.id, fact);
      // Also allow matching by exact fact.id even in live mode
      known.set(fact.id, fact);
    });
    const dedup = new Set<string>();
    for (const key of ids) {
      const hit = known.get(key);
      if (!hit) throw new Error("Unknown source");
      if (!dedup.has(hit.id)) {
        dedup.add(hit.id);
        selected.push(hit);
      }
    }
    if (mode === "live" && selected.length > 0) {
      const topics = new Set(
        selected
          .filter((item) => item.kind === "guide")
          .map((item) => item.id.split(":")[0]),
      );
      for (const fact of facts) {
        if (selected.length >= 4) break;
        if (fact.kind === "guide" && topics.has(fact.id.split(":")[0]) && !dedup.has(fact.id)) {
          dedup.add(fact.id);
          selected.push(fact);
        }
      }
    }
  } catch {
    selected = [];
  }

  return {
    answer: selected.length ? selected.map((s) => s.text).join("\n\n") : HELP_UNKNOWN,
    sources: selected,
    notice: HELP_NOTICE,
    model: modelLabel,
    grounded: selected.length > 0,
  };
}

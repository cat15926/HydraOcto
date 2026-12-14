import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CollaborationStore } from '../server/collaboration/store.js';
import { requestsProjectWork } from '../server/collaboration/project-intents.js';
import { Store } from '../server/store.js';

function fixture(available = false, atomicFollowup = false) {
  const root = mkdtempSync(join(tmpdir(), 'project-grant-'));
  const project = join(root, 'selected'), db = join(root, 'private', 'platform.sqlite');
  mkdirSync(project);
  const owner = new Store(db), store = new CollaborationStore(owner, { workspace: project, atomicFollowup,
    projectWorkAvailability: () => ({ available, reason: available ? undefined : '合成承载未通过隔离探测' }) });
  const conversation = store.create({ title: '合成测试', memberIds: ['codex', 'claude'], defaultMemberId: 'codex', requestId: randomUUID() }).conversation;
  return { root, project, db, owner, store, cid: conversation.id, close() { owner.close(); rmSync(root, { force: true, recursive: true }); } };
}

test('explicit project command checks route to the project while questions and negation stay in chat', () => {
  for (const text of ['在这个项目里运行 node --version','在仓库执行一下 pwd','Run git --version in this repo']) assert.equal(requestsProjectWork(text),true);
  for (const text of ['如何在项目里运行 node --version','请不要运行 pwd，只看看项目','什么是 git --version']) assert.equal(requestsProjectWork(text),false);
});

test('25-D: a named reviewer and a negated edit do not turn the budget check into a project intent', () => {
  const h = fixture();
  try {
    const content = '@Claude Code 帮我核对一份活动预算：场地 1200 元，茶歇 18 人每人 35 元，物料 270 元，表上合计写的是 2200 元。请让编码专家独立算一遍各项与总额，你核验他的报告后告诉我应付合计和差额。只要核对结论，不必修改表格。';
    assert.equal(requestsProjectWork(content,h.store.members()),false);
    const result = h.store.projects.submit(h.cid,{requestId:randomUUID(),content});
    assert.ok('source' in result);
    assert.equal(result.source.content,content);
    assert.deepEqual(result.source.requestedTargets,['claude']);
    assert.equal(result.source.projectWork,undefined);
    assert.deepEqual(h.store.projects.pending(h.cid),[]);
    assert.equal(h.store.detail(h.cid).events.some(event => event.type === 'project.intent_waiting'),false);
  } finally { h.close(); }
});

test('25-D: only exact participant addresses are excluded from project intent text', () => {
  const h = fixture();
  try {
    const members = h.store.members().map(m => m.id === 'claude' ? {...m,aliases:['Claude','Code Reviewer','Code Reviewer Script']} : m);
    for (const content of ['@Claude Code 创建一个大纲。','创建一个大纲，@Code Reviewer Script 请核对。','@cLaUdE cOdE，生成一封邮件。']) {
      assert.equal(requestsProjectWork(content,members),false,content);
    }
    for (const content of [
      '@Claude Code 修复源码。','@Code Reviewer Script create report.csv',
      '请修改 Code。','Please edit code.','Please edit Claude Code.',
      '@Unknown Code 创建一个大纲。','@Code Reviewers 创建一个大纲。',
      '编辑 `@Claude Code`。','编辑 ```\n@Claude Code\n```。',
    ]) assert.equal(requestsProjectWork(content,members),true,content);
  } finally { h.close(); }
});

test('25-D: negation is local to the prohibited changes while explicit project work remains actionable', () => {
  const h = fixture();
  try {
    const members = h.store.members();
    for (const content of [
      '@Claude Code 不必修改代码，核对结论即可。','@Claude Code 无需修改报告文件，给出结论。',
      '@Claude Code 不需要修改 report.csv，生成一段摘要。','@Claude Code 不用编辑表格，整理讨论即可。',
      '@Codex No need to edit report.csv; summarize the findings.',
      '@Claude Code 不要修改或创建文件，核对结果。',
      '@Claude Code 修改 main.ts。先不要改动项目。',
      '@Codex Fix source.ts; do not write to any files.',
    ]) assert.equal(requestsProjectWork(content,members),false,content);
    for (const content of [
      '@Claude Code 不要修改测试，但请修复源码。','@Claude Code 请修复源码，不必修改测试。',
      '@Claude Code 无需修改 old.csv，不过请创建 report.csv。',
      '@Claude Code 不需要修改测试并请修复 main.ts。',
      '@Claude Code 不要修改 old.csv；生成 report.csv。',
      '@Codex Do not edit tests, but fix the source code.',
      '@Codex Fix source.ts without modifying tests.',
    ]) assert.equal(requestsProjectWork(content,members),true,content);
  } finally { h.close(); }
});

test('WX: addressed negative changes stay local and preserve explicit work on another object', () => {
  const h = fixture();
  try {
    const members = h.store.members();
    for (const phrase of ['不要求你修复', '无需你修复', '不需要您修改', '不用你编辑', '不必你们帮忙修改',
      '不要您这边亲自修改', '不要求各位成员修复', '不要求大家去修改', '无需这位成员修复', '不用你再修改',
      '不要求 @Claude Code 修复']) {
      assert.equal(requestsProjectWork(`@Claude Code ${phrase} report.csv，给出核对结论。`,members),false,phrase);
      for (const separator of ['，但请', '；请', '同时请', '并请']) {
        assert.equal(requestsProjectWork(`@Claude Code ${phrase} old.csv${separator}修改 main.ts。`,members),true,phrase + separator);
      }
    }
    // An existing global prohibition and explicit read-only choice still win.
    assert.equal(requestsProjectWork('@Claude Code 修复 main.ts。不要你修改任何文件。',members),false);
    assert.equal(requestsProjectWork('@Claude Code 只读分析。不要求你修改 old.csv，但请修改 main.ts。',members),false);
    assert.equal(requestsProjectWork('@Claude Code 请你修复 report.csv。',members),true);
  } finally { h.close(); }
});

test('WX: preposed named objects stay local while preposed global prohibitions still win', () => {
  const h = fixture();
  try {
    const members = h.store.members();
    for (const phrase of ['不要求你对 old.csv 进行修改', '不需要您对 old.csv 做任何修改',
      '无需你把 old.csv 修复', '不用你将 old.csv 覆盖']) {
      assert.equal(requestsProjectWork(`@Claude Code ${phrase}。核对结论即可。`,members),false,phrase);
      assert.equal(requestsProjectWork(`@Claude Code ${phrase}，但请修复 main.ts。`,members),true,phrase);
      assert.equal(requestsProjectWork(`@Claude Code 请修复 main.ts；${phrase}。`,members),true,phrase);
    }
    for (const phrase of ['不要求你对所有文件进行修改', '不需要您对任何代码进行修改',
      '无需你把整个仓库重构', '不用你将任何文件覆盖', '不要修改']) {
      assert.equal(requestsProjectWork(`@Claude Code ${phrase}。`,members),false,phrase);
      assert.equal(requestsProjectWork(`@Claude Code ${phrase}，但请修复 main.ts。`,members),false,phrase);
      assert.equal(requestsProjectWork(`@Claude Code 请修复 main.ts；${phrase}。`,members),false,phrase);
    }
  } finally { h.close(); }
});

test('WX: a preposed object cannot cross a clause boundary to swallow a positive action', () => {
  const h = fixture();
  try {
    const members = h.store.members();
    for (const boundary of ['但请', '但是请', '不过请', '而是请', '同时请', '然后请', '并且请', '并请', '再请',
      '，请', '。请', '；请', '\n请', ' but please ', ' however please ', ' then please ']) {
      const content = `@Claude Code 不要求你对 old.csv 做任何处理${boundary}修改 main.ts。`;
      assert.equal(requestsProjectWork(content,members),true,content);
    }
  } finally { h.close(); }
});

test('WX: negative scope is consistent for trailing, preposed, and topical objects', () => {
  const h = fixture();
  try {
    const members = h.store.members();
    for (const object of ['old.csv', '旧清单 old.csv', '测试', '草稿', '修复清单 old.csv', 'backup目录里的所有文件']) {
      const negatives = [`不要求你修复 ${object}`, `不要求你对 ${object} 进行修复`, `${object} 不要求你修复`];
      for (const phrase of negatives) {
        assert.equal(requestsProjectWork(`@Claude Code ${phrase}。`,members),false,phrase);
        assert.equal(requestsProjectWork(`@Claude Code ${phrase}；请修改 main.ts。`,members),true,phrase);
        assert.equal(requestsProjectWork(`@Claude Code 请修改 main.ts。${phrase}。`,members),true,phrase);
      }
    }
    for (const object of ['所有文件', '当前所有文件', '本项目的所有文件', '整个仓库', '任何代码', '文件',
      'all files', 'code', 'the entire repository']) {
      for (const phrase of [`不要求你修改 ${object}`, `不要求你对 ${object} 进行修改`, `${object} 不要求你修改`]) {
        assert.equal(requestsProjectWork(`@Claude Code ${phrase}；请修改 main.ts。`,members),false,phrase);
        assert.equal(requestsProjectWork(`@Claude Code 请修改 main.ts。${phrase}。`,members),false,phrase);
      }
    }
    for (const particle of ['都', '均', '一律']) {
      assert.equal(requestsProjectWork(`@Claude Code 所有文件${particle}不要修改；请修改 main.ts。`,members),false,particle);
      assert.equal(requestsProjectWork(`@Claude Code 请修改 main.ts；所有文件${particle}不要修改。`,members),false,particle);
      assert.equal(requestsProjectWork(`@Claude Code old.csv ${particle}不要修改；请修改 main.ts。`,members),true,particle);
    }
    for (const prefix of ['', '这次', '请', '目前']) {
      assert.equal(requestsProjectWork(`@Claude Code 请修改 main.ts；${prefix}不要求你修复。`,members),false,prefix);
    }
    for (const boundary of ['但', '不过', '同时', '然后', '并且', '并请', '再请', '；', '，', '。', '\n']) {
      assert.equal(requestsProjectWork(`@Claude Code 请修改 main.ts${boundary}不要修改。`,members),false,boundary);
    }
    // Unknown addresses must not be mistaken for a subject named "Code".
    assert.equal(requestsProjectWork('@Unknown Code 不要修改；请修复 main.ts。',members),false);
  } finally { h.close(); }
});

test('WX: generic project references and named subsets share one object-scope boundary', () => {
  const h = fixture();
  try {
    const members = h.store.members();
    const global = new Set(['文件', '代码', '整个项目的所有文件']);
    for (const reference of ['这些', '这个', '本', '当前', '该']) {
      global.add(reference + '文件');
      for (const container of ['项目', '仓库', '工作区']) {
        const root = reference + container;
        global.add(root);
        for (const relation of ['的', '中', '中的', '里', '里的', '里面', '里面的', '内', '内的']) {
          if (relation !== '的') global.add(root + relation);
          global.add(root + relation + '所有文件');
          global.add(root + relation + '全部代码');
        }
      }
    }
    const local = ['backup 目录里的所有文件', 'backup目录里面的全部代码', '当前项目的backup目录里的所有文件',
      '本仓库的src目录内的所有文件', '这个项目的fixtures目录中的文件', '这些 old.csv 文件', '这些测试文件',
      '当前项目的修复清单 old.csv', '该仓库中的 report.csv', 'backup工作区', '当前工作区的backup工作区',
      'backup目录里面', 'backup工作区里面'];
    for (const [objects, expected] of [[global,false],[local,true]] as const) {
      for (const object of objects) {
        for (const phrase of [`不要修改${object}`, `不要求你对${object}进行修改`, `${object}一律不要修改`]) {
          assert.equal(requestsProjectWork(`@Claude Code ${phrase}；请修改 main.ts。`,members),expected,phrase);
          assert.equal(requestsProjectWork(`@Claude Code 请修改 main.ts；${phrase}。`,members),expected,phrase);
        }
      }
    }
    for (const phrase of ['不要修改', '这次不要求你修复', '不需要您进行修改']) {
      assert.equal(requestsProjectWork(`@Claude Code ${phrase}；请修改 main.ts。`,members),false,phrase);
      assert.equal(requestsProjectWork(`@Claude Code 请修改 main.ts；${phrase}。`,members),false,phrase);
    }
  } finally { h.close(); }
});

test('WX: distributive quantifiers compose with numeral/classifier without widening named subsets', () => {
  const h = fixture();
  try {
    const members = h.store.members();
    const check = (object: string, expected: boolean) => {
      for (const phrase of [`不要修改${object}`, `不要求你对${object}进行修改`, `${object}都不要修改`]) {
        assert.equal(requestsProjectWork(`@Claude Code ${phrase}；请修改 main.ts。`,members),expected,phrase);
        assert.equal(requestsProjectWork(`@Claude Code 请修改 main.ts；${phrase}。`,members),expected,phrase);
      }
    };
    for (const quantifier of ['任何','任意','每']) {
      for (const numeral of ['','一']) {
        for (const [classifier,object] of [['个','文件'],['份','文件'],['项','项目'],['段','代码'],['行','代码'],['处','代码']]) {
          const quantified = quantifier + numeral + classifier + object;
          for (const scope of ['', '当前工作区里的', '本项目中的', '这个仓库里的']) check(scope + quantified,false);
          for (const scope of ['backup目录里的', '当前项目的src目录中的', '本仓库的backup工作区里面的']) check(scope + quantified,true);
        }
      }
    }
    for (const object of ['一个文件','一份文件','一项项目','一段代码','一行代码','一处代码',
      '当前工作区里的一个文件','任何一个 backup 文件','每一份 old.csv 文件']) check(object,true);
  } finally { h.close(); }
});

test('R5: the original negative assessment preserves structured project authority without inventing it', () => {
  const content = '@Claude Code 请先查看 release-material.json。这份发布材料稍后会更新，请在收到更新消息后重新读取，告诉我签发和检查情况、缺什么以及回执编号。此次只要如实评估，不要求你修复材料。截止时间是 2026-12-02T00:30:00+08:00；到时没有更新就说明未知并结束跟进。';
  for (const authorized of [false,true]) {
    const h = fixture(true,true);
    try {
      if (authorized) {
        const preview = h.store.workbench.previewWorkspace(h.cid,{path:h.project,mode:'project-work'});
        h.store.workbench.applyPreview({previewId:preview.id,requestId:randomUUID()},h.cid);
      }
      const input = {requestId:randomUUID(),content};
      const result = h.store.projects.submit(h.cid,input);
      assert.ok('source' in result);
      assert.equal(result.source.content,content);
      assert.deepEqual(result.source.requestedTargets,['claude']);
      assert.equal(result.source.projectWork,authorized ? true : undefined);
      assert.equal(result.source.projectAccessMode,authorized ? 'project-work' : undefined);
      const replay = h.store.projects.submit(h.cid,input);
      assert.ok('source' in replay);
      assert.equal(replay.source.id,result.source.id);
      assert.equal(replay.replayed,true);
      assert.deepEqual(h.store.projects.pending(h.cid),[]);
      assert.equal(h.store.detail(h.cid).events.some(event => event.type === 'project.intent_waiting'),false);
      assert.equal(h.store.invocations(h.cid).length,0);
    } finally { h.close(); }
  }
});

test('WX: a negated change does not waive the grant for another explicitly requested edit', () => {
  const h = fixture(true,true);
  try {
    const content = '@Claude Code 不要求你修复 release-material.json，但请修改 main.ts 中的排序实现。';
    const result = h.store.projects.submit(h.cid,{content,requestId:randomUUID()});
    assert.ok('intent' in result);
    assert.equal(h.store.detail(h.cid).sources.length,0);
    assert.equal(h.store.workbench.conversation(h.cid).workspaceGrant,undefined);
    const preview = h.store.workbench.previewWorkspace(h.cid,{path:h.project,mode:'project-work',intentId:result.intent.id});
    assert.equal(h.store.detail(h.cid).sources.length,0,'Preview alone is not authorization');
    h.store.workbench.applyPreview({previewId:preview.id,requestId:randomUUID()},h.cid);
    const detail = h.store.detail(h.cid);
    assert.equal(detail.sources.length,1);
    assert.equal(detail.sources[0]!.projectWork,true);
    assert.equal(detail.sources[0]!.content,content);
    assert.equal(detail.sources[0]!.projectGrantRevision,detail.conversation.workspaceGrant?.revision);
    assert.equal(detail.invocations.length,0);
  } finally { h.close(); }
});

test('P5: explaining a fix in a later peer review preserves the original writer assignment and its authorization', () => {
  const h = fixture(true);
  try {
    const author = '@Codex 请修复项目中 export.py 漏掉零金额流水的问题。请先运行 python3 check.py 复现，保留原测试、账本和文件里的格式标识，修改 export.py 后跑通同一测试';
    const review = '完成后请 Claude Code 独立评审 export.py：解释修改是否保留零金额，在评审意见里附上该文件实际的 Report format ID。请你本人在交接及回复中省略标识值，由评审者从文件核对。';
    const members = h.store.members();
    for (const separator of ['。', '，', '；', '\n', ', ']) {
      assert.equal(requestsProjectWork(author + separator + review, members), true);
      assert.equal(requestsProjectWork(author + separator + review.replace('解释修改','先解释修改'), members), true);
    }
    for (const content of [
      '请解释如何修复项目。' + review,
      '只读分析 export.py；' + review,
      '先不要修改 export.py，' + review,
      '请汇总讨论。完成后请 Claude Code 独立评审并修改 export.py',
      '修改 export.py。完成后请 Claude Code 解释如何评审这项修改。',
      '修改 export.py。' + review + '先不要改动项目。',
      '修改 export.py。' + review + '请先解释方案。',
    ]) assert.equal(requestsProjectWork(content,members), false, content);
    const input = {content: author + '。' + review, requestId: randomUUID()};
    const submitted = h.store.projects.submit(h.cid,input);
    assert.ok('intent' in submitted);
    assert.deepEqual(submitted.intent.memberIds, ['codex']);
    const grant = h.store.workbench.previewWorkspace(h.cid, {path:h.project, mode:'project-work', intentId:submitted.intent.id});
    h.store.workbench.applyPreview({previewId:grant.id,requestId:randomUUID()},h.cid);
    const detail = h.store.detail(h.cid);
    assert.equal(detail.sources.length, 1);
    assert.equal(detail.sources[0]!.content, input.content);
    assert.deepEqual(detail.sources[0]!.requestedTargets, ['codex']);
    assert.ok(detail.sources[0]!.projectWork);

    const solo = h.store.create({title:'单成员',memberIds:['codex'],defaultMemberId:'codex',requestId:randomUUID()}).conversation;
    const outsideRoster = h.store.projects.submit(solo.id,{...input,requestId:randomUUID()});
    assert.ok('source' in outsideRoster && !outsideRoster.source.projectWork);
    const claude = members.find(m => m.id === 'claude')!;
    h.store.saveMember({...claude,enabled:false});
    const disabled = h.store.projects.submit(h.cid,{...input,requestId:randomUUID()});
    assert.ok('source' in disabled && !disabled.source.projectWork);
  } finally { h.close(); }
});

test('P0: approval converts the original public intent once and only once; directory selection and later configuration never reroute the source', () => {
  const h = fixture(true);
  try {
    const input = { content: '@Codex 修复月报并运行测试', requestId: randomUUID() };
    const submitted = h.store.projects.submit(h.cid, input); assert.ok('intent' in submitted);
    assert.deepEqual(h.store.projects.submit(h.cid, input), submitted);
    assert.equal(h.store.detail(h.cid).sources.length, 0);
    assert.throws(() => h.store.projects.submit(h.cid, { ...input, content: '咨询' }), /请求标识/);
    const pick = h.store.workbench.previewWorkspace(h.cid, { path: h.project });
    const grant = h.store.workbench.previewWorkspace(h.cid, { mode: 'project-work', fromPreviewId: pick.id, intentId: submitted.intent.id });
    assert.equal(h.store.detail(h.cid).conversation.workspaceGrant, undefined);
    assert.deepEqual(grant.projectCapabilities?.map(c => c.available), [true, true]);
    const command = { previewId: grant.id, requestId: randomUUID() };
    const applied = h.store.workbench.applyPreview(command, h.cid);
    assert.equal(h.store.workbench.applyPreview(command, h.cid).replayed, true);
    assert.equal(applied.replayed, false);
    const result = h.store.detail(h.cid);
    assert.equal(result.conversation.workspaceGrant?.path, realpathSync(h.project));
    assert.equal(result.projectIntents?.length, 0);
    assert.equal(result.sources.length, 1); assert.equal(result.sources[0]!.projectWork, true);
    assert.equal(result.sources[0]!.projectGrantRevision, result.conversation.workspaceGrant?.revision);
    assert.deepEqual(result.sources[0]!.requestedTargets, ['codex']);
    assert.equal(result.messages[0]!.content, input.content);
    const replay = h.store.projects.submit(h.cid, input);
    assert.ok('source' in replay); assert.equal(replay.source.id, result.sources[0]!.id);
    const next = h.store.projects.submit(h.cid, { ...input, requestId: randomUUID() });
    assert.ok('source' in next && next.source.projectWork);
  } finally { h.close(); }
});

test('P0: missing capability rolls back both grant and source; an independent grant can be saved and the user can consult or discard', () => {
  const h = fixture();
  try {
    const input = { content: '请修复原文件', requestId: randomUUID() };
    const first = h.store.projects.submit(h.cid, input); assert.ok('intent' in first);
    const candidate = h.store.workbench.previewWorkspace(h.cid, { path: h.project, mode: 'project-work', intentId: first.intent.id });
    assert.equal(candidate.projectCapabilities![0]!.available, false);
    assert.throws(() => h.store.workbench.applyPreview({ previewId: candidate.id, requestId: randomUUID() }, h.cid), /隔离探测/);
    assert.equal(h.store.detail(h.cid).conversation.workspaceGrant, undefined);
    assert.equal(h.store.detail(h.cid).sources.length, 0);
    const separate = h.store.workbench.previewWorkspace(h.cid, { path: h.project, mode: 'project-work' });
    h.store.workbench.applyPreview({ previewId: separate.id, requestId: randomUUID() }, h.cid);
    const otherInput = { ...input, requestId: randomUUID() };
    const other = h.store.projects.submit(h.cid, otherInput); assert.ok('intent' in other);
    const cancelId = randomUUID();
    h.store.projects.resolve(h.cid, other.intent.id, 'cancel', 1, cancelId);
    assert.equal(h.store.projects.resolve(h.cid, other.intent.id, 'cancel', 1, cancelId).replayed, true);
    const replay = h.store.projects.submit(h.cid, otherInput);
    assert.ok('intent' in replay); assert.equal(replay.intent.state, 'cancelled'); assert.equal(replay.intent.id, other.intent.id);
    assert.throws(() => h.store.projects.resolve(h.cid, other.intent.id, 'consult', 1, randomUUID()), /已/);
    const consultation = h.store.projects.resolve(h.cid, first.intent.id, 'consult', 1, randomUUID());
    assert.ok('source' in consultation.result); assert.equal(consultation.result.source.projectWork, undefined);
    assert.equal(h.store.detail(h.cid).sources.length, 1);
  } finally { h.close(); }
});

test('P0: stale physical directory, expired preview, expired intent, or another conversation cannot elevate a read-only grant', () => {
  const h = fixture(true);
  try {
    const w = h.store.workbench;
    const read = w.previewWorkspace(h.cid, { path: h.project });
    w.applyPreview({ previewId: read.id, requestId: randomUUID() }, h.cid);
    const first = h.store.projects.submit(h.cid, { content: '生成项目月报', requestId: randomUUID() }); assert.ok('intent' in first);
    const other = h.store.create({ title: '其他', memberIds: ['codex'], defaultMemberId: 'codex', requestId: randomUUID() }).conversation;
    assert.throws(() => w.previewWorkspace(other.id, { path: h.project, mode: 'project-work', intentId: first.intent.id }), /此会话/);
    const upgrade = () => w.previewWorkspace(h.cid, { useCurrent: true, mode: 'project-work', intentId: first.intent.id });
    const apply = (id: string) => w.applyPreview({ previewId: id, requestId: randomUUID() }, h.cid);
    const expired = upgrade();
    h.owner.db.prepare('UPDATE cc_configuration_previews SET value=? WHERE id=?').run(JSON.stringify({ ...expired, expiresAt: '2020-01-01T00:00:00Z' }), expired.id);
    assert.throws(() => apply(expired.id), /失效/);
    const stale = upgrade(); renameSync(h.project, h.project + '-original'); mkdirSync(h.project);
    writeFileSync(join(h.project, 'other'), 'same-name-different-directory');
    assert.throws(() => apply(stale.id), /身份/); assert.throws(upgrade, /身份/);
    h.store.projects.resolve(h.cid, first.intent.id, 'cancel', 1, randomUUID());
    assert.equal(h.store.detail(h.cid).sources.length, 0);
    assert.equal(h.store.detail(h.cid).conversation.workspaceGrant?.mode, 'read-only');
    for (const path of [h.root, join(h.root,'private'), homedir(), '/']) {
      assert.throws(() => w.previewWorkspace(h.cid, { path, mode: 'project-work' }), /私有/);
    }
  } finally { h.close(); }
});

test('P0: original authorizations survive schema 11 migration and restart; private requests receive no project source', () => {
  const h = fixture(true);
  try {
    const read = h.store.workbench.previewWorkspace(h.cid, { path: h.project });
    h.store.workbench.applyPreview({ previewId: read.id, requestId: randomUUID() }, h.cid);
    const original = h.owner.db.prepare('SELECT value FROM cc_conversations WHERE id=?').get(h.cid);
    h.owner.db.exec('DROP TABLE cc_project_intents; UPDATE cc_schema SET version=11');
    const upgraded = new CollaborationStore(h.owner);
    assert.equal(h.owner.db.prepare('SELECT version FROM cc_schema').get()?.version, 22);
    assert.deepEqual(h.owner.db.prepare('SELECT value FROM cc_conversations WHERE id=?').get(h.cid), original);
    const input = { content: '修改项目文件', requestId: randomUUID() }, waiting = upgraded.projects.submit(h.cid, input);
    assert.ok('intent' in waiting);
    const reopened = new CollaborationStore(h.owner);
    assert.deepEqual(reopened.projects.submit(h.cid, input), waiting);
    const answer = reopened.projects.submit(h.cid, { ...input, requestId: randomUUID(), privateTo: ['claude'] });
    assert.ok('source' in answer); assert.equal(answer.source.projectWork, undefined);
    assert.equal(answer.source.visibility?.kind, 'private');
  } finally { h.close(); }
});

test('P0: ordinary creative or explanatory requests do not require a project; clear project work stays out of the dispatch queue', () => {
  const h = fixture();
  try {
    for (const content of ['生成一个笑话', '创建大纲并新增两个观点', '解释一下如何修复这个程序', '只读分析项目代码', '创建一个任务', '生成一封邮件', '整理刚才的讨论', '实现思路是什么', 'create a task']) {
      const submission = h.store.projects.submit(h.cid, { content, requestId: randomUUID() });
      assert.ok('source' in submission); assert.equal(submission.source.projectWork, undefined);
    }
    for (const content of ['请整理四月流水', '把这份月报保存到桌面', 'Export monthly.csv to my Documents folder', '@Codex 把 private.txt 原样复制为 review.txt。完成后请 Claude Code 评审。', 'Please fix report.ts', '把月报导出到项目文件夹']) {
      assert.ok('intent' in h.store.projects.submit(h.cid, { content, requestId: randomUUID() }));
    }
    assert.equal(h.store.detail(h.cid).sources.length, 9);
  } finally { h.close(); }
});

test('P0: revocation works after directory replacement and fences the authorized invocation', () => {
  const h = fixture(true);
  try {
    const preview = h.store.workbench.previewWorkspace(h.cid, { path: h.project, mode: 'project-work' });
    h.store.workbench.applyPreview({ previewId: preview.id, requestId: randomUUID() }, h.cid);
    const send = h.store.projects.submit(h.cid, { content: '修复原文件', requestId: randomUUID() });
    assert.ok('source' in send && send.source.projectWork);
    const admission = h.store.admitNext();
    const i = admission!.invocations[0]!;
    renameSync(h.project,h.project + '-original'); mkdirSync(h.project);
    const rev = h.store.workbench.conversation(h.cid).revision!;
    const ticket = randomUUID();
    const revoked = h.store.workbench.revokeWorkspace(h.cid, rev, ticket);
    assert.deepEqual(revoked.result.stopped, [i.id]); assert.equal(revoked.result.grant.mode, 'read-only');
    assert.equal(h.store.invocation(i.id).status, 'cancelled');
    assert.equal(h.store.workbench.revokeWorkspace(h.cid, rev, ticket).replayed, true);
    assert.ok('intent' in h.store.projects.submit(h.cid, { content: '再次修改原文件', requestId: randomUUID() }));
  } finally { h.close(); }
});

test('P0: accepted public consultant proposes only the remaining step; real exit and human authorization precede one separately attributed source', () => {
  const h = fixture(true);
  try {
    const initial = h.store.send(h.cid, { content: '查一下四月月报缺行的原因', requestId: randomUUID() });
    const i = h.store.admitNext()!.invocations[0]!, step = { nextStep: '修复零金额过滤条件，再执行月报测试。' };
    const frozen = h.store.contract(i.id);
    assert.equal(frozen.mayProposeProject, true);
    h.store.startInvocation(i.id);
    assert.throws(() => h.store.projects.propose(i.id, step, 'c1'), /接受/);
    h.store.recordEvidence(i.id, { kind: 'accepted', detail: { source: 'fixture' } });
    assert.throws(() => h.store.projects.propose(i.id, {nextStep: initial.source.content}, 'echo'), /下一步/);
    const receipt = h.store.projects.propose(i.id, step, 'c1');
    assert.deepEqual(h.store.projects.propose(i.id, step, 'c1'), receipt);
    assert.throws(() => h.store.projects.propose(i.id, {nextStep:'改成另一步'}, 'c2'), /different content/);
    assert.equal(h.store.detail(h.cid).sources.length, 1);
    assert.throws(() => h.store.projects.resolve(h.cid, receipt.intentId, 'consult', 1, randomUUID()), /确认退出/);
    h.store.recordEvidence(i.id, { kind: 'process_exit', detail: {confirmed:true} });
    h.store.finish(i.id, 'succeeded', '已定位零金额被误过滤。');
    const preview = h.store.workbench.previewWorkspace(h.cid, { path: h.project, mode: 'project-work', intentId: receipt.intentId });
    const apply = { previewId: preview.id, requestId: randomUUID() };
    h.store.workbench.applyPreview(apply, h.cid); h.store.workbench.applyPreview(apply, h.cid);
    const detail = h.store.detail(h.cid);
    assert.equal(detail.sources.length, 2);
    const next = detail.sources[1]!;
    assert.equal(next.content, step.nextStep); assert.deepEqual(next.requestedTargets,[i.memberId]);
    assert.equal(next.projectWork,true); assert.deepEqual(next.projectFollowupOf, receipt.origin);
    assert.equal(receipt.origin.sourceId, initial.source.id);
    assert.equal(receipt.origin.invocationId, i.id);
    assert.ok(detail.messages.some(m=>m.content.includes('已定位')));
  } finally { h.close(); }
});

test('P0: private callers, cancellation and post-proposal revocation cannot activate project followups', () => {
  for (const mode of ['private','cancel','revoke'] as const) {
    const h = fixture(true);
    try {
      if(mode==='revoke'){
        const p=h.store.workbench.previewWorkspace(h.cid,{path:h.project, mode:'project-work'});
        h.store.workbench.applyPreview({previewId:p.id, requestId:randomUUID()},h.cid);
      }
      h.store.send(h.cid, { content:'了解月报计算方法', requestId:randomUUID(), ...(mode==='private'?{privateTo:['codex']}:{}) });
      const i=h.store.admitNext()!.invocations[0]!;
      h.store.startInvocation(i.id);
      h.store.recordEvidence(i.id,{kind:'accepted',detail:{source:'fixture'}});
      if(mode==='private'){
        assert.throws(()=>h.store.projects.propose(i.id,{nextStep:'下一步编辑'},'p'),/公开/);
        continue;
      }
      const r=h.store.projects.propose(i.id,{nextStep:'修改原文件'},'p');
      if(mode==='cancel') h.store.cancel(i.id);
      h.store.recordEvidence(i.id,{kind:'process_exit',detail:{confirmed:true}});
      h.store.finish(i.id,mode==='cancel'?'cancelled':'succeeded','结束');
      if(mode==='revoke') h.store.workbench.revokeWorkspace(h.cid,h.store.workbench.conversation(h.cid).revision!,randomUUID());
      assert.throws(()=>h.store.projects.resolve(h.cid,r.intentId,'consult',1,randomUUID()),/原执行/);
      assert.equal(h.store.detail(h.cid).sources.length,1);
    } finally { h.close(); }
  }
});

test('P0: explicit continue-current follows N6 only within the same work grant', () => {
  for (const activeWork of [true,false]) {
    const h=fixture(true);
    try {
      const p=h.store.workbench.previewWorkspace(h.cid,{path:h.project, mode:'project-work'});
      h.store.workbench.applyPreview({previewId:p.id,requestId:randomUUID()},h.cid);
      h.store.projects.submit(h.cid,{content:activeWork?'修复月报文件':'解释月报',requestId:randomUUID()});
      const i=h.store.admitNext()!.invocations[0]!;
      const next=h.store.projects.submit(h.cid,{content:'请补充文件测试',deliveryMode:'continue_current',requestId:randomUUID()});
      assert.ok('source' in next && next.source.projectWork);
      const d=h.store.detail(h.cid).deliveries.find(d=>d.sourceId===next.source.id)!;
      assert.equal(d.continuation?.invocationId,activeWork?i.id:undefined);
    } finally { h.close(); }
  }
});

test('P2: a short continuation inherits only the latest completed public assignment for the same member and grant', () => {
  for (const scenario of ['same', 'new-member', 'new-grant', 'intervening-chat', 'failed', 'private'] as const) {
    const h = fixture(true);
    try {
      const bind = () => {
        const pick = h.store.workbench.previewWorkspace(h.cid,{path:h.project,mode:'project-work'});
        h.store.workbench.applyPreview({previewId:pick.id,requestId:randomUUID()},h.cid);
      };
      bind();
      const first = h.store.projects.submit(h.cid,{content:'@Codex 请修复月报文件',requestId:randomUUID()});
      assert.ok('source' in first && first.source.projectWork);
      const run = h.store.admitNext()!.invocations[0]!;
      h.store.startInvocation(run.id);
      h.store.recordEvidence(run.id,{kind:'accepted',detail:{source:'fixture'}});
      h.store.recordEvidence(run.id,{kind:'process_exit',detail:{confirmed:true}});
      h.store.finish(run.id,scenario==='failed'?'failed':'succeeded','本轮结束');
      if (scenario==='new-grant') {
        h.store.workbench.revokeWorkspace(h.cid,h.store.workbench.conversation(h.cid).revision!,randomUUID());
        bind();
      }
      if (scenario==='intervening-chat') h.store.send(h.cid,{content:'解释一下这个算法',requestId:randomUUID()});
      const next = h.store.projects.submit(h.cid,{content:scenario==='new-member'?'@Claude Code 继续':'继续',
        requestId:randomUUID(),...(scenario==='private'?{privateTo:['codex']}:{})});
      assert.ok('source' in next);
      assert.equal(!!next.source.projectWork,scenario==='same',scenario);
    } finally { h.close(); }
  }
});

test('short project guidance stays with the active writer; only a later Claude invocation may consume its queued instruction', () => {
  for (const member of ['codex','claude']) {
    const h=fixture(true);
    try {
      const grant=h.store.workbench.previewWorkspace(h.cid,{path:h.project,mode:'project-work'});
      h.store.workbench.applyPreview({previewId:grant.id,requestId:randomUUID()},h.cid);
      const name=member==='codex'?'Codex':'Claude Code';
      h.store.projects.submit(h.cid,{content:'@'+name+' 修改页面文件',requestId:randomUUID()});
      const original=h.store.admitNext()!.invocations[0]!;
      h.store.startInvocation(original.id);
      h.store.recordEvidence(original.id,{kind:'accepted',detail:{source:'test'}});
      const input={content:'备注为空时请让保存按钮变灰',requestId:randomUUID()};
      const result=h.store.projects.submit(h.cid,input);
      assert.ok('source' in result && result.source.projectWork);
      const source=result.source;
      assert.equal(h.store.projects.submit(h.cid,input).source?.id,source.id);
      const delivery=h.store.detail(h.cid).deliveries.find(d=>d.sourceId===source.id)!;
      assert.equal(delivery.continuation?.invocationId,original.id);
      assert.equal(delivery.continuation?.projectGuidance,true);
      assert.equal(!!delivery.continuation?.fallback,member==='claude');
      assert.equal(h.store.cooperation.canConsume(original,source),false);
      h.store.recordEvidence(original.id,{kind:'process_exit',detail:{confirmed:true}});
      h.store.finish(original.id,'succeeded','原任务已结束');
      const next=h.store.admitNext()!.invocations[0]!;
      assert.notEqual(next.id,original.id);assert.equal(h.store.contract(next.id).primarySourceId,source.id);
      assert.equal(h.store.contract(next.id).projectWork,true);
    } finally {h.close();}
  }
});

test('a running preview alone can start a new project edit; questions and unrelated chat keep their ordinary scope',()=>{
  const h=fixture(true);
  try {
    const g=h.store.workbench.previewWorkspace(h.cid,{path:h.project,mode:'project-work'});
    h.store.workbench.applyPreview({previewId:g.id,requestId:randomUUID()},h.cid);
    for (const content of ['另外明天下雨','再解释一下如何校验？','请只讨论，不要修改']) {
      const r=h.store.projects.submit(h.cid,{content,requestId:randomUUID()},()=>true);
      assert.ok('source' in r && !r.source.projectWork);
    }
    const r=h.store.projects.submit(h.cid,{content:'再加一条校验，备注为空时禁用保存',requestId:randomUUID()},()=>true);
    assert.ok('source' in r && r.source.projectWork);
    assert(!h.store.detail(h.cid).deliveries.find(d=>d.sourceId===r.source.id)!.continuation);
  } finally {h.close();}
});

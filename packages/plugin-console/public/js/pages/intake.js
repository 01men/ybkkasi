/**
 * 自助入驻（#/intake，优化清单 C4 · 2026-12-01）：
 *   tab=我的申请 mine —— 登录态提交过的入驻申请：状态 / 负责人 / 审批通过后一次性领取机器凭证；
 *   tab=提交申请 apply —— 四类资产（Agent / AI 应用 / MCP 服务 / Skill）的入驻表单，负责人自动为本人；
 *   tab=待审申请 review（持 approval.decide 才显示）—— 公开通道与登录态的全部待审申请，确认负责人后跳审批中心裁决；
 *   tab=公开通道 public —— 还没有账号的资产提供方走 /api/intake/apply（匿名 + 一次性领取码），给出接口说明与指引文档入口。
 * 入驻申请与审批单（kind=asset.intake）同一条链路：通过即登记草稿资源，agent / app 的机器凭证只经「领取」一次性下发。
 */
import { api, session } from '../api.js'
import rqI18n from '../i18n.js'
import { icon } from '../icons.js'
import {
  h, $, $$, esc, toast, openModal, collectForm, field, inputField, textareaField, selectField,
  fmtTime, emptyState, sectionHead, tabRow, copyText,
} from '../ui.js'

const KIND_OPTIONS = [
  { value: 'agent', label: 'Agent（数字员工）' }, { value: 'app', label: 'AI 应用' },
  { value: 'mcp', label: 'MCP 服务' }, { value: 'skill', label: 'Skill' },
]
const STATUS_BADGE = {
  pending: ['badge-warn', '待审批'], approved: ['badge-ok', '已通过（待领取）'], claimed: ['badge-ok', '已领取'],
  rejected: ['badge-danger', '已驳回'], expired: ['badge-muted', '已过期'],
}
const statusBadge = (status) => {
  const [cls, label] = STATUS_BADGE[status] ?? ['badge-muted', status]
  return `<span class="badge ${cls}">${esc(rqI18n.t(label))}</span>`
}

export async function renderIntake(content, params) {
  const canDecide = session.can('approval.decide')
  const tab = ['mine', 'apply', 'review', 'public'].includes(params.get('tab')) ? params.get('tab') : 'mine'
  const [mine, pending, users] = await Promise.all([
    api.get('/api/intake/mine'),
    canDecide ? api.get('/api/intake/applications?status=pending').catch(() => null) : null,
    canDecide && session.can('iam.user.read') ? api.get('/api/iam/users?limit=500').catch(() => null) : null,
  ])
  const mineItems = mine?.items ?? []
  const approvedCount = mineItems.filter((item) => item.status === 'approved').length

  content.innerHTML = `
    ${sectionHead({
      label: 'INTAKE',
      title: '自助入驻',
      extra: '把 Agent / AI 应用 / MCP 服务 / Skill 以「先申请、后审批、一次性领凭证」的方式放进平台 · 负责人就是你自己',
    })}
    <div id="intake-tabs" style="margin-bottom:14px"></div>
    <div id="intake-body"></div>`

  const body = $('#intake-body')
  $('#intake-tabs').appendChild(tabRow([
    { key: 'mine', label: '我的申请', badge: mineItems.length, badgeTone: approvedCount > 0 ? 'warn' : undefined },
    { key: 'apply', label: '提交申请' },
    ...(canDecide ? [{ key: 'review', label: '待审申请', badge: pending?.items?.length ?? 0, badgeTone: (pending?.items?.length ?? 0) > 0 ? 'warn' : undefined }] : []),
    { key: 'public', label: '公开通道' },
  ], tab, (key) => { location.hash = `#/intake?tab=${key}` }))

  if (tab === 'apply') await renderApply(body)
  else if (tab === 'review') await renderReview(body, pending?.items ?? [], Array.isArray(users) ? users : (users?.users ?? []))
  else if (tab === 'public') renderPublic(body)
  else await renderMine(body, mineItems)
}

// ============ tab：我的申请 ============

async function renderMine(host, items) {
  host.innerHTML = `
    <div class="card" style="overflow:hidden">
      <div style="padding:14px 20px;border-bottom:1px solid var(--border);display:flex;gap:10px;align-items:center;flex-wrap:wrap">
        <span class="card-title" style="margin:0">${icon('boxes', 15)} ${esc(rqI18n.t('我的入驻申请'))}</span>
        <span class="fs-12 text-3">${esc(rqI18n.t('审批通过后凭证只可领取一次；过期或丢失请联系负责人在控制台轮换机器凭证'))}</span>
      </div>
      <div id="intake-mine-list"></div>
    </div>`
  const list = $('#intake-mine-list')
  if (!items.length) {
    list.appendChild(emptyState({ title: rqI18n.t('还没有入驻申请'), desc: rqI18n.t('到「提交申请」把你的 Agent / 应用 / MCP 服务 / Skill 放进平台'), icon: 'boxes' }))
    return
  }
  list.innerHTML = `<table class="table"><thead><tr>
      <th>${esc(rqI18n.t('类型'))}</th><th>${esc(rqI18n.t('名称'))}</th><th>${esc(rqI18n.t('状态'))}</th>
      <th>${esc(rqI18n.t('负责人'))}</th><th>${esc(rqI18n.t('提交时间'))}</th><th></th>
    </tr></thead><tbody>
    ${items.map((item) => `<tr>
      <td>${esc(item.kindLabel ?? item.kind)}</td>
      <td><b>${esc(item.name)}</b>${item.summary ? `<div class="fs-12 text-3">${esc(item.summary)}</div>` : ''}</td>
      <td>${statusBadge(item.status)}${item.status === 'rejected' && item.reason ? `<div class="fs-12" style="color:var(--danger);margin-top:4px">${esc(rqI18n.t('原因：{reason}', { reason: item.reason }))}</div>` : ''}
        ${item.status === 'approved' && item.claimExpiresAt ? `<div class="fs-12 text-3" style="margin-top:4px">${esc(rqI18n.t('领取截止：{time}', { time: fmtTime(item.claimExpiresAt) }))}</div>` : ''}</td>
      <td>${esc(item.ownerName ?? '—')}</td>
      <td class="fs-12 text-3">${esc(timeAgo(item.submittedAt))}</td>
      <td style="text-align:right">${item.status === 'approved' ? `<button class="btn btn-primary btn-sm" data-claim="${esc(item.applyId)}">${icon('key', 13)} ${esc(rqI18n.t('领取凭证'))}</button>` : ''}
        ${item.resourceId && item.kind !== 'agent' && item.kind !== 'app' && (item.status === 'claimed' || item.status === 'approved') ? `<a class="btn btn-default btn-sm" href="${esc(assetHash(item.kind, item.resourceId))}">${esc(rqI18n.t('查看资产'))}</a>` : ''}</td>
    </tr>`).join('')}
    </tbody></table>`
  $$('[data-claim]').forEach((btn) => {
    btn.onclick = async () => {
      btn.classList.add('btn-loading')
      try {
        const result = await api.post(`/api/intake/mine/${btn.dataset.claim}/claim`, {})
        showCredential(result)
        location.hash = '#/intake?tab=mine'
        renderIntake($('#page-content'), new URLSearchParams('tab=mine'))
      } catch (error) {
        toast(error.message, 'error')
      } finally {
        btn.classList.remove('btn-loading')
      }
    }
  })
}

const assetHash = (kind, id) => kind === 'skill' ? `#/skills?focus=${encodeURIComponent(id)}` : kind === 'mcp' ? `#/mcp?focus=${encodeURIComponent(id)}` : kind === 'app' ? `#/apps?focus=${encodeURIComponent(id)}` : `#/agents?focus=${encodeURIComponent(id)}`

/** 凭证只显示一次：弹窗展示 + 复制按钮 + 醒目告警。 */
function showCredential(result) {
  const cred = result?.credential
  const modal = openModal({
    title: rqI18n.t('接入凭证（只显示这一次）'),
    body: `
      <div class="muted-box mb-14" style="display:flex;gap:8px;border-color:var(--danger-border);background:var(--danger-bg)">
        ${icon('alert', 15)}<span><b>${esc(rqI18n.t('请立即安全保存'))}</b>${esc(rqI18n.t('：clientSecret 不会再出现，关闭后无法找回；丢失只能由负责人在控制台轮换。'))}</span>
      </div>
      <div class="fs-12 text-3 mb-14">${esc(result?.kind ?? '')} · ${esc(result?.name ?? '')}${result?.slug ? ` · <span class="mono">${esc(result.slug)}</span>` : ''}</div>
      ${cred ? `
      ${field('clientId', `<input class="input mono" readonly value="${esc(cred.clientId ?? '')}">`, { full: true })}
      ${field('clientSecret', `<input class="input mono" readonly type="password" id="intake-secret" value="${esc(cred.clientSecret ?? '')}">`, { full: true })}
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn btn-default btn-sm" id="intake-copy-id">${icon('copy', 13)} ${esc(rqI18n.t('复制 clientId'))}</button>
        <button class="btn btn-default btn-sm" id="intake-copy-secret">${icon('copy', 13)} ${esc(rqI18n.t('复制 clientSecret'))}</button>
        <button class="btn btn-default btn-sm" id="intake-toggle-secret">${esc(rqI18n.t('显示 / 隐藏'))}</button>
      </div>` : `<div class="fs-13 text-2">${esc(rqI18n.t('该类资产没有机器凭证：MCP 服务已登记为草稿，Skill 已进入扫描与上架审批流程。'))}</div>`}
      <p class="fs-12 text-3" style="margin-top:14px">${esc(result?.note ?? '')}</p>`,
    foot: `<button class="btn btn-primary" data-cancel>${esc(rqI18n.t('我已保存，关闭'))}</button>`,
  })
  modal.el.querySelector('[data-cancel]').onclick = () => modal.close()
  // copyText 自带「已复制到剪贴板」提示，失败时自行 toast
  modal.el.querySelector('#intake-copy-id')?.addEventListener('click', () => copyText(cred.clientId ?? ''))
  modal.el.querySelector('#intake-copy-secret')?.addEventListener('click', () => copyText(cred.clientSecret ?? ''))
  modal.el.querySelector('#intake-toggle-secret')?.addEventListener('click', (event) => {
    const input = modal.el.querySelector('#intake-secret')
    input.type = input.type === 'password' ? 'text' : 'password'
    event.currentTarget.blur()
  })
}

// ============ tab：提交申请 ============

async function renderApply(host) {
  const kindField = () => field(rqI18n.t('资产类型'), selectField('kind', KIND_OPTIONS), { required: true })
  host.innerHTML = `
    <div class="grid-2" style="grid-template-columns:3fr 2fr;align-items:start">
      <div class="card card-pad">
        <div class="card-title" style="margin-bottom:14px">${icon('fileCheck', 15)} ${esc(rqI18n.t('提交入驻申请'))}</div>
        <form id="intake-form" class="form-grid">
          ${kindField()}
          ${field(rqI18n.t('名称'), inputField('name', { placeholder: rqI18n.t('平台内唯一，≤60 字') }), { required: true })}
          ${field(rqI18n.t('一句话简介'), inputField('summary', { placeholder: rqI18n.t('给审批人看：这是什么、给谁用') }), { full: true })}
          ${field(rqI18n.t('详细说明'), textareaField('description', { placeholder: rqI18n.t('能力边界、数据接触面、调用方式…') }), { full: true })}
          <div id="intake-kind-fields" style="grid-column:1/-1"></div>
          <div style="grid-column:1/-1;display:flex;gap:10px;align-items:center;flex-wrap:wrap">
            <button class="btn btn-primary" type="submit" id="intake-submit">${icon('check', 14)} ${esc(rqI18n.t('提交申请'))}</button>
            <span class="fs-12 text-3">${esc(rqI18n.t('负责人自动为你本人；审批通过即登记为草稿，机器凭证在「我的申请」一次性领取'))}</span>
          </div>
        </form>
      </div>
      <div class="card card-pad">
        <div class="card-title" style="margin-bottom:10px">${esc(rqI18n.t('审批看什么'))}</div>
        <ul class="fs-13 text-2" style="line-height:1.8;padding-left:18px;margin:0">
          <li>${esc(rqI18n.t('名称是否与已有资产 / 在途申请重复'))}</li>
          <li>${esc(rqI18n.t('模型须在平台模型目录内；MCP 工具风险一律先登记为 unknown'))}</li>
          <li>${esc(rqI18n.t('Skill 的 SKILL.md 进入扫描与两级上架审批，入驻通过 ≠ 已上架'))}</li>
          <li>${esc(rqI18n.t('地址只收 http(s)；控制字符会被清理，超长字段会被截断'))}</li>
        </ul>
      </div>
    </div>`

  const kindFields = $('#intake-kind-fields')
  const renderKindFields = () => {
    const kind = $('#intake-form [name=kind]').value
    kindFields.innerHTML = {
      agent: `
        ${field(rqI18n.t('模型'), inputField('model', { value: 'deepseek-chat', placeholder: 'deepseek-chat' }))}
        ${field(rqI18n.t('风险等级'), selectField('riskLevel', [{ value: 'medium', label: 'medium' }, { value: 'low', label: 'low' }, { value: 'high', label: 'high' }]))}
        ${field(rqI18n.t('入口地址'), inputField('entryUrl', { placeholder: 'https://' }), { full: true })}`,
      app: `
        ${field(rqI18n.t('应用类型'), selectField('appType', ['web', 'h5', 'miniapp', 'desktop', 'api'].map((value) => ({ value, label: value }))))}
        ${field(rqI18n.t('入口地址'), inputField('entryUrl', { placeholder: 'https://' }), { full: true })}`,
      mcp: `
        ${field(rqI18n.t('服务地址'), inputField('endpoint', { placeholder: 'https://host/mcp' }), { required: true, full: true })}
        ${field(rqI18n.t('传输'), selectField('transport', [{ value: 'http', label: 'http' }, { value: 'sse', label: 'sse' }]))}
        ${field(rqI18n.t('工具清单'), textareaField('tools', { placeholder: rqI18n.t('每行一个：工具名 或 工具名: 一句话说明（≤50 个）') }), { full: true })}`,
      skill: `
        ${field(rqI18n.t('SKILL.md 全文'), textareaField('content', { placeholder: '# 技能名\n\n## 何时使用…' }), { required: true, full: true })}
        ${field(rqI18n.t('类目'), inputField('category', { placeholder: rqI18n.t('平台标准类目，如 研发 / 办公提效') }))}
        ${field(rqI18n.t('标签'), inputField('tags', { placeholder: rqI18n.t('逗号分隔，≤10 个') }))}`,
    }[kind] ?? ''
  }
  $('#intake-form [name=kind]').onchange = renderKindFields
  renderKindFields()

  $('#intake-form').onsubmit = async (event) => {
    event.preventDefault()
    const form = collectForm($('#intake-form'))
    const payload = { kind: form.kind, name: form.name, summary: form.summary, description: form.description }
    if (form.kind === 'agent') Object.assign(payload, { model: form.model, riskLevel: form.riskLevel, entryUrl: form.entryUrl })
    if (form.kind === 'app') Object.assign(payload, { appType: form.appType, entryUrl: form.entryUrl })
    if (form.kind === 'mcp') Object.assign(payload, {
      endpoint: form.endpoint, transport: form.transport,
      tools: String(form.tools ?? '').split('\n').map((line) => line.trim()).filter(Boolean)
        .map((line) => { const [name, ...rest] = line.split(/[:：]/); return { name: name.trim(), description: rest.join(':').trim() } }),
    })
    if (form.kind === 'skill') Object.assign(payload, {
      content: form.content, category: form.category,
      tags: String(form.tags ?? '').split(/[,，]/).map((tag) => tag.trim()).filter(Boolean),
    })
    const btn = $('#intake-submit')
    btn.classList.add('btn-loading')
    try {
      await api.post('/api/intake/mine', payload)
      toast(rqI18n.t('入驻申请已提交，等待审批'))
      location.hash = '#/intake?tab=mine'
      renderIntake($('#page-content'), new URLSearchParams('tab=mine'))
    } catch (error) {
      toast(error.message, 'error')
    } finally {
      btn.classList.remove('btn-loading')
    }
  }
}

// ============ tab：待审申请（审批人） ============

async function renderReview(host, items, users) {
  const userOptions = [{ value: '', label: rqI18n.t('（审批人代管）') }, ...users.map((user) => ({ value: user.id, label: `${user.displayName ?? user.username ?? user.id} · ${user.username ?? ''}` }))]
  host.innerHTML = `
    <div class="card" style="overflow:hidden">
      <div style="padding:14px 20px;border-bottom:1px solid var(--border);display:flex;gap:10px;align-items:center;flex-wrap:wrap">
        <span class="card-title" style="margin:0">${icon('fileCheck', 15)} ${esc(rqI18n.t('待审入驻申请'))}</span>
        <span class="fs-12 text-3">${esc(rqI18n.t('公开申请填的联系方式不是账号：先确认负责人再裁决；未确认即通过则由审批人代管'))}</span>
      </div>
      <div id="intake-review-list"></div>
    </div>`
  const list = $('#intake-review-list')
  if (!items.length) {
    list.appendChild(emptyState({ title: rqI18n.t('没有待审的入驻申请'), icon: 'check' }))
    return
  }
  list.innerHTML = `<table class="table"><thead><tr>
      <th>${esc(rqI18n.t('类型'))}</th><th>${esc(rqI18n.t('名称 / 申请人'))}</th><th>${esc(rqI18n.t('负责人'))}</th><th>${esc(rqI18n.t('提交时间'))}</th><th></th>
    </tr></thead><tbody>
    ${items.map((item) => `<tr data-apply="${esc(item.applyId)}">
      <td>${esc(item.kindLabel ?? item.kind)}<div class="fs-11 text-3">${esc(item.channel === 'public' ? rqI18n.t('公开通道') : rqI18n.t('登录态'))}</div></td>
      <td><b>${esc(item.name)}</b>${item.summary ? `<div class="fs-12 text-3">${esc(item.summary)}</div>` : ''}
        <div class="fs-12 text-3">${esc(item.applicant)}${item.contact ? ` · ${esc(item.contact)}` : ''}</div></td>
      <td>${users.length ? selectField(`owner-${esc(item.applyId)}`, userOptions, { value: item.ownerId ?? '' }) : `<input class="input" name="owner-${esc(item.applyId)}" value="${esc(item.ownerId ?? '')}" placeholder="user id">`}
        ${item.ownerName ? `<div class="fs-12 text-3">${esc(item.ownerName)}</div>` : ''}</td>
      <td class="fs-12 text-3">${esc(timeAgo(item.submittedAt))}</td>
      <td style="text-align:right;white-space:nowrap">
        <button class="btn btn-default btn-sm" data-owner="${esc(item.applyId)}">${esc(rqI18n.t('确认负责人'))}</button>
        <a class="btn btn-primary btn-sm" href="#/approvals?focus=${esc(item.approvalId ?? '')}">${icon('fileCheck', 13)} ${esc(rqI18n.t('去裁决'))}</a>
      </td>
    </tr>`).join('')}
    </tbody></table>`
  $$('[data-owner]').forEach((btn) => {
    btn.onclick = async () => {
      const row = btn.closest('tr')
      const applyId = btn.dataset.owner
      const select = row.querySelector(`[name=owner-${applyId}]`)
      const ownerId = select?.value ?? ''
      if (!ownerId) return toast(rqI18n.t('请选择负责人（留空即审批人代管，无需确认）'), 'error')
      btn.classList.add('btn-loading')
      try {
        await api.put(`/api/intake/applications/${applyId}/owner`, { ownerId })
        toast(rqI18n.t('负责人已确认'))
        renderIntake($('#page-content'), new URLSearchParams('tab=review'))
      } catch (error) {
        toast(error.message, 'error')
      } finally {
        btn.classList.remove('btn-loading')
      }
    }
  })
}

// ============ tab：公开通道 ============

function renderPublic(host) {
  host.innerHTML = `
    <div class="grid-2" style="grid-template-columns:3fr 2fr;align-items:start">
      <div class="card card-pad">
        <div class="card-title" style="margin-bottom:10px">${icon('globe', 15)} ${esc(rqI18n.t('还没有账号的提供方：匿名申请'))}</div>
        <p class="fs-13 text-2" style="line-height:1.75">${esc(rqI18n.t('公开通道免登录：提交申请时拿到申请编号与一次性领取码，凭它查询进度；审批通过后一次性领取接入凭证。领取码只显示一次、平台只存哈希。'))}</p>
        <div class="code-block" style="font-size:12px;max-height:none">POST /api/intake/apply     ${esc(rqI18n.t('提交申请（匿名）→ applyId + 领取码'))}
POST /api/intake/status    ${esc(rqI18n.t('查询进度 ← applyId + 领取码'))}
POST /api/intake/claim     ${esc(rqI18n.t('通过后一次性领取凭证 ← applyId + 领取码'))}</div>
        <div style="display:flex;gap:10px;margin-top:14px;flex-wrap:wrap">
          <a class="btn btn-primary" href="/docs/asset-intake-guide.md" target="_blank" rel="noopener">${icon('fileCheck', 14)} ${esc(rqI18n.t('接入指引（公开文档）'))}</a>
          <button class="btn btn-default" id="intake-copy-endpoint">${icon('copy', 13)} ${esc(rqI18n.t('复制申请接口地址'))}</button>
        </div>
        <p class="fs-12 text-3" style="margin-top:12px">${esc(rqI18n.t('限制：全局待审上限、同一来源在途与每小时提交上限、同名去重；申请 14 天未审批过期，凭证 72 小时内领取。'))}</p>
      </div>
      <div class="card card-pad">
        <div class="card-title" style="margin-bottom:10px">${esc(rqI18n.t('审批人须知'))}</div>
        <ul class="fs-13 text-2" style="line-height:1.8;padding-left:18px;margin:0">
          <li>${esc(rqI18n.t('公开单的联系方式只是文本，负责人以你确认的在册账号为准'))}</li>
          <li>${esc(rqI18n.t('MCP 工具风险先登记 unknown，写能力另走风险登记审批'))}</li>
          <li>${esc(rqI18n.t('机器凭证的初始密钥在执行期即丢弃，申请人领取时才轮换出一次性明文'))}</li>
        </ul>
      </div>
    </div>`
  $('#intake-copy-endpoint').onclick = () => copyText(`${location.origin}/api/intake/apply`)
}

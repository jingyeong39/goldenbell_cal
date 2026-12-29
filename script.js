"use strict";

const STORAGE_KEY = "goldenBellDataV1";
const SCHEMA_VERSION = 1;
let appData = null;
let currentView = "main";
let saveTimer = null;
let conflictLocked = false;
let undoStack = [];
let participantSort = "registration";

const $ = (selector, root = document) => root.querySelector(selector);
const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, c => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]));
const uid = (prefix) => `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2,9)}`;
const nowISO = () => new Date().toISOString();

function emptySession(id) {
  return { id, status:"unconfigured", participants:[], questions:[], answers:{}, draftSelections:{}, currentQuestionId:null,
    tieBreakQuestions:[], tieBreakAnswers:{}, awardRanks:{}, finalizedAt:null, updatedAt:nowISO() };
}

function emptyData() {
  return { schemaVersion:SCHEMA_VERSION, revision:1, lastSavedAt:null, activeSessionId:"round1",
    sessions:{ round1:emptySession("round1"), round2:emptySession("round2") } };
}

function loadData() {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (!raw) { appData = emptyData(); setSaveState("저장 완료", appData.lastSavedAt); return; }
  try {
    const parsed = JSON.parse(raw);
    validateData(parsed);
    appData = parsed;
    setSaveState("저장 완료", parsed.lastSavedAt);
  } catch (error) {
    appData = emptyData();
    setSaveState("저장 실패");
    showModal("저장 데이터 복구 필요", `<p>LocalStorage 데이터가 손상되었거나 지원되지 않는 형식입니다.</p><p class="error-list">${escapeHtml(error.message)}</p><p>데이터를 덮어쓰지 않았습니다. JSON 백업을 선택해 복원하거나 저장소를 직접 확인하세요.</p>`,
      [{label:"JSON 복원", action:()=>$("#jsonFileInput").click()}, {label:"확인", action:closeModal}]);
  }
}

function setSaveState(text, time) {
  $("#saveState").textContent = text;
  $("#saveState").style.color = text === "저장 실패" ? "var(--wrong)" : "var(--green)";
  $("#saveTime").textContent = time ? `마지막 저장 ${formatDateTime(time)}` : "";
}

function formatDateTime(value) {
  if (!value) return "-";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "-" : d.toLocaleString("ko-KR");
}

function saveNow({manual=false}={}) {
  if (conflictLocked) { setSaveState("저장 실패"); showToast("다른 탭의 변경이 있어 저장이 차단되었습니다."); return false; }
  setSaveState("저장 중");
  try {
    appData.revision = (appData.revision || 0) + 1;
    appData.lastSavedAt = nowISO();
    for (const session of Object.values(appData.sessions)) session.updatedAt = appData.lastSavedAt;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(appData));
    setSaveState("저장 완료", appData.lastSavedAt);
    if (manual) showToast("데이터를 저장했습니다.");
    return true;
  } catch (error) {
    setSaveState("저장 실패");
    showModal("저장 실패", `<p>LocalStorage 저장 공간 부족 또는 브라우저 제한 때문에 저장하지 못했습니다.</p><p class="error-list">${escapeHtml(error.message)}</p><p>현재 화면 데이터는 유지됩니다. 즉시 JSON 백업을 다운로드하세요.</p>`,
      [{label:"JSON 백업 다운로드", action:()=>downloadJSON("all")}, {label:"확인", action:closeModal}]);
    return false;
  }
}

function scheduleSave() { clearTimeout(saveTimer); saveTimer = setTimeout(()=>saveNow(), 150); }

function validateData(data) {
  if (!data || data.schemaVersion !== SCHEMA_VERSION) throw new Error("지원하지 않는 데이터 구조 버전입니다.");
  if (!data.sessions || !data.sessions.round1 || !data.sessions.round2) throw new Error("필수 타임 데이터가 없습니다.");
  for (const sid of ["round1","round2"]) {
    const s = data.sessions[sid];
    if (!s || s.id !== sid || !Array.isArray(s.participants) || !Array.isArray(s.questions) ||
        !s.answers || !s.draftSelections) throw new Error(`${sid} 데이터 형식이 잘못되었습니다.`);
    const pids = s.participants.map(p=>p.id);
    const qids = s.questions.map(q=>q.id);
    if (new Set(pids).size !== pids.length) throw new Error(`${sid} 참가자 ID가 중복됩니다.`);
    if (new Set(s.participants.map(p=>p.studentId)).size !== s.participants.length) throw new Error(`${sid} 학번이 중복됩니다.`);
    if (new Set(qids).size !== qids.length) throw new Error(`${sid} 문제 ID가 중복됩니다.`);
  }
}

function activeSession() { return appData.sessions[appData.activeSessionId]; }

function sessionLabel(id) { return id === "round1" ? "1타임" : "2타임"; }

function statusLabel(s) {
  if (s.status === "finished") return "종료";
  if (s.status === "in_progress") return "진행 중";
  if (s.status === "configured") return "진행 전";
  return "미설정";
}

function makeQuestions(s, count) {
  const existing = s.questions;
  if (count < existing.length) {
    return existing.slice(0,count);
  }
  const result = existing.slice();
  while (result.length < count) result.push({id:uid("q"), questionNumber:result.length+1, createdAt:nowISO()});
  return result;
}

function setQuestionCount(s, count) {
  const oldQuestions = s.questions;
  s.questions = makeQuestions(s, count);
  const allowed = new Set(s.questions.map(q=>q.id));
  for (const qid of Object.keys(s.answers)) if (!allowed.has(qid)) delete s.answers[qid];
  for (const qid of Object.keys(s.draftSelections)) if (!allowed.has(qid)) delete s.draftSelections[qid];
  s.questions.forEach((q,i)=>q.questionNumber=i+1);
  if (oldQuestions.length > count) {
    if (s.currentQuestionId && !allowed.has(s.currentQuestionId)) s.currentQuestionId=s.questions.at(-1)?.id || null;
  } else if (!s.currentQuestionId && s.questions.length) s.currentQuestionId=s.questions[0].id;
  s.status = s.participants.length && s.questions.length ? "configured" : "unconfigured";
  s.updatedAt=nowISO();
}

function calculateStats(s) {
  const result = new Map();
  for (const p of s.participants) {
    let correct=0, wrong=0, ungraded=0;
    for (const q of s.questions) {
      const state=s.answers[q.id]?.[p.id];
      if (state==="correct") correct++;
      else if (state==="wrong") wrong++;
      else ungraded++;
    }
    const rate = correct+wrong>0 ? correct/(correct+wrong)*100 : null;
    result.set(p.id,{correct,wrong,ungraded,rate});
  }
  const sorted=[...s.participants].sort((a,b)=>{
    const ac=result.get(a.id).correct, bc=result.get(b.id).correct;
    return bc-ac || a.registrationOrder-b.registrationOrder;
  });
  let rank=0, prev=null;
  const ranks=new Map();
  sorted.forEach((p,index)=>{
    const c=result.get(p.id).correct;
    if (c!==prev) { rank=index+1; prev=c; }
    ranks.set(p.id,rank);
  });
  return {stats:result,ranks,sorted};
}

function gradeCompleted(s) { return s.questions.filter(q=>q.id in s.answers && s.answers[q.id]?.graded).length; }

function currentQuestion(s) { return s.questions.find(q=>q.id===s.currentQuestionId) || s.questions[0] || null; }

function render() {
  $("#mainNav").querySelectorAll("button").forEach(b=>b.classList.toggle("nav-active",b.dataset.view===currentView));
  if (currentView==="main") renderMain();
  if (currentView==="settings") renderSettings();
  if (currentView==="grading") renderGrading();
  if (currentView==="records") renderRecords();
  if (currentView==="results") renderResults();
}

function renderMain() {
  const cards=["round1","round2"].map(id=>{
    const s=appData.sessions[id], calc=calculateStats(s);
    const completed=s.questions.filter(q=>s.answers[q.id]?.graded).length;
    const current=currentQuestion(s);
    return `<article class="round-card">
      <h2><span>${sessionLabel(id)}</span><span class="status">${escapeHtml(statusLabel(s))}</span></h2>
      <div class="meta-grid">
        <div>참가자<strong>${s.participants.length}명</strong></div>
        <div>전체 문제<strong>${s.questions.length}개</strong></div>
        <div>채점 완료<strong>${completed}개</strong></div>
        <div>현재 문제<strong>${current ? current.questionNumber+"번" : "-"}</strong></div>
      </div>
      <p>마지막 저장: ${formatDateTime(s.updatedAt)}</p>
      <div class="button-row">
        ${s.status==="unconfigured"?`<button class="primary" data-action="new-round" data-id="${id}">새로 설정하기</button>`:""}
        ${s.status!=="unconfigured"?`<button data-action="edit-round" data-id="${id}">설정 수정</button>`:""}
        ${s.status==="configured"?`<button class="primary" data-action="start-round" data-id="${id}">채점 시작</button>`:""}
        ${s.status==="in_progress"?`<button class="primary" data-action="continue-round" data-id="${id}">이어서 진행</button>`:""}
        ${s.status!=="unconfigured"?`<button data-action="open-records" data-id="${id}">전체 채점 기록 확인</button><button data-action="open-results" data-id="${id}">최종 결과 확인</button>`:""}
        ${s.status!=="unconfigured"?`<button data-action="download-csv" data-id="${id}">CSV 다운로드</button><button data-action="download-json" data-id="${id}">JSON 백업 다운로드</button>`:""}
      </div>
    </article>`;
  }).join("");
  $("#app").innerHTML=`<div class="page">
    <div class="round-grid">${cards}</div>
    <div class="section">
      <h3>공통 기능</h3>
      <div class="button-row">
        <button data-action="download-csv-all">전체 타임 CSV 다운로드</button>
        <button data-action="download-json" data-id="all">전체 데이터 JSON 백업</button>
        <button data-action="restore-json">JSON 백업 파일 불러오기</button>
        <button class="danger" data-action="reset-all">전체 기록 초기화</button>
        <button data-action="manual-save">수동 저장</button>
      </div>
    </div>
  </div>`;
}

function renderSettings() {
  const s=activeSession();
  const sorted=[...s.participants].sort(participantSort==="studentId"?((a,b)=>a.studentId.localeCompare(b.studentId,"ko")):((a,b)=>a.registrationOrder-b.registrationOrder));
  const rows=sorted.map(p=>`<tr>
    <td>${String(p.participantNumber).padStart(2,"0")}</td><td>${escapeHtml(p.studentId)}</td><td class="name-col">${escapeHtml(p.name)}</td>
    <td><div class="table-actions"><button data-action="edit-participant" data-id="${p.id}">수정</button><button class="danger" data-action="delete-participant" data-id="${p.id}">삭제</button></div></td>
  </tr>`).join("");
  $("#app").innerHTML=`<div class="page">
    <div class="toolbar"><h2 style="margin:0">${sessionLabel(s.id)} 설정</h2><span class="badge">${statusLabel(s)}</span></div>
    <div class="section">
      <h3>참가자 개별 등록</h3>
      <div class="form-grid" id="participantForm">
        <label class="field">학번<input id="studentId" inputmode="numeric" maxlength="20" placeholder="20101"></label>
        <label class="field">이름<input id="participantName" placeholder="김민지"></label>
        <button class="primary" id="addParticipant">참가자 추가</button>
      </div>
    </div>
    <div class="section">
      <h3>참가자 명단 일괄 등록</h3>
      <div class="form-grid full">
        <label class="field">한 줄에 학번과 이름<textarea id="bulkText" placeholder="20101 김민지&#10;20102 이서연"></textarea></label>
        <div><p id="bulkPreview">등록 예정 인원: 0명</p><button id="bulkPreviewButton">등록 예정 확인</button> <button class="primary" id="bulkAdd">일괄 등록</button></div>
      </div>
      <div id="bulkErrors" class="error-list"></div>
    </div>
    <div class="section">
      <div class="toolbar">
        <strong>등록된 참가자 ${s.participants.length}명</strong>
        <input type="search" id="participantSearch" placeholder="학번 또는 이름 검색">
        <select id="participantSort"><option value="registration">등록 순서</option><option value="studentId">학번순</option></select>
      </div>
      <div class="table-wrap"><table><thead><tr><th>번호</th><th>학번</th><th>이름</th><th>관리</th></tr></thead><tbody id="participantRows">${rows||`<tr><td colspan="4">등록된 참가자가 없습니다.</td></tr>`}</tbody></table></div>
    </div>
    <div class="section">
      <h3>전체 문제 수</h3>
      <div class="toolbar"><input id="questionCount" type="number" min="1" value="${s.questions.length||""}" placeholder="예: 30"><button class="primary" id="saveQuestionCount">문제 수 적용</button></div>
    </div>
    <div class="button-row">
      <button class="primary" id="saveSettings">설정 저장</button>
      <button class="success" id="startFromSettings">골든벨 시작하기</button>
      <button id="backMain">메인 화면으로 돌아가기</button>
      <button class="danger" id="resetCurrentRecord">현재 타임 채점 기록만 초기화</button>
      <button class="danger" id="resetCurrent">현재 타임 전체 초기화</button>
    </div>
  </div>`;
  $("#participantSort").value=participantSort;
}

function renderGrading() {
  const s=activeSession();
  if (!s.participants.length || !s.questions.length) { showView("settings"); showToast("참가자와 전체 문제 수를 먼저 설정하세요."); return; }
  if (s.status==="unconfigured") s.status="configured";
  const q=currentQuestion(s);
  if (!q) return;
  const completed=s.questions.filter(item=>s.answers[item.id]?.graded).length;
  const percent=s.questions.length?Math.round(completed/s.questions.length*100):0;
  const selected=new Set(s.draftSelections[q.id]||[]);
  const calc=calculateStats(s);
  const ranking=calc.sorted.map(p=>{
    const st=calc.stats.get(p.id);
    const rank=calc.ranks.get(p.id);
    const cls=rank===1?"rank-top-1":rank===2?"rank-top-2":rank===3?"rank-top-3":"";
    return `<tr class="${cls}"><td>${rank}위${rank===[...calc.ranks.values()].filter(v=>v===rank).length?"":""}</td><td>${escapeHtml(p.studentId)}</td><td class="name-col">${escapeHtml(p.name)}</td><td>${st.correct}</td></tr>`;
  }).join("");
  $("#app").innerHTML=`<div class="page-wide">
    <div class="grading-info">
      <div><strong>${sessionLabel(s.id)}</strong> · ${q.questionNumber}번 문제 / 전체 ${s.questions.length}문제</div>
      <div class="stats"><span>채점 완료 <strong>${completed}</strong></span><span>진행률 <strong>${percent}%</strong></span><span id="gradingSave">자동 저장 대기</span></div>
    </div>
    <div class="grading-layout">
      <section class="grading-panel">
        <h3>정답자 선택 목록 · 선택 <span id="selectedCount">${selected.size}</span>명 / 전체 ${s.participants.length}명</h3>
        <div class="toolbar" style="padding:7px">
          <input type="search" id="gradingSearch" placeholder="학번 또는 이름 검색">
          <button id="selectAll">전체 선택</button><button id="selectNone">전체 해제</button><button id="invertSelection">선택 반전</button>
          <select id="gradingSort"><option value="registration">등록 순서</option><option value="studentId">학번순</option></select>
        </div>
        <div class="participant-list" id="participantList"></div>
      </section>
      <section class="grading-panel">
        <h3>실시간 순위표</h3>
        <div class="ranking-list"><table class="ranking-table"><thead><tr><th>순위</th><th>학번</th><th>이름</th><th>정답 수</th></tr></thead><tbody>${ranking}</tbody></table></div>
      </section>
    </div>
    <div class="grading-footer">
      <button id="prevQuestion" ${s.questions.indexOf(q)<=0?"disabled":""}>이전 문제</button>
      <select id="questionJump">${s.questions.map(item=>`<option value="${item.id}" ${item.id===q.id?"selected":""}>${item.questionNumber}번</option>`).join("")}</select>
      <button id="clearDraft">현재 선택 초기화</button>
      <div class="spacer"></div>
      <button data-action="manual-save">수동 저장</button>
      <button class="primary" id="confirmGrade">${q.questionNumber===s.questions.length?"채점 확정 및 최종 결과":"채점 확정 및 다음 문제"}</button>
      <button class="danger" id="finishRound">채점 종료</button>
    </div>
  </div>`;
  renderParticipantList();
}

function renderParticipantList() {
  const s=activeSession(), q=currentQuestion(s);
  if (!q) return;
  const search=($("#gradingSearch")?.value||"").trim().toLowerCase();
  const sort=$("#gradingSort")?.value||"registration";
  let participants=[...s.participants];
  if (sort==="studentId") participants.sort((a,b)=>a.studentId.localeCompare(b.studentId,"ko"));
  else participants.sort((a,b)=>a.registrationOrder-b.registrationOrder);
  if (search) participants=participants.filter(p=>p.studentId.includes(search)||p.name.toLowerCase().includes(search));
  const calc=calculateStats(s);
  const selected=new Set(s.draftSelections[q.id]||[]);
  const rows=participants.map(p=>{
    const st=calc.stats.get(p.id);
    return `<div class="participant-row ${selected.has(p.id)?"selected":""}" data-participant-id="${p.id}" role="checkbox" aria-checked="${selected.has(p.id)}">
      <div><input type="checkbox" ${selected.has(p.id)?"checked":""}></div><div>${String(p.participantNumber).padStart(2,"0")}</div>
      <div>${escapeHtml(p.studentId)}</div><div class="name">${escapeHtml(p.name)}</div><div class="count">${st.correct}</div>
    </div>`;
  }).join("");
  $("#participantList").innerHTML=`<div class="list-header"><span>선택</span><span>번호</span><span>학번</span><span>이름</span><span>누적</span></div>${rows||`<div style="padding:14px">검색 결과가 없습니다.</div>`}`;
  const count=selected.size;
  const countEl=$("#selectedCount"); if(countEl) countEl.textContent=count;
}

function renderRecords() {
  const s=activeSession();
  const calc=calculateStats(s);
  const searchValue=$("#recordSearch")?.value||"";
  let participants=[...s.participants];
  if (searchValue) participants=participants.filter(p=>p.studentId.includes(searchValue)||p.name.includes(searchValue));
  const sort=$("#recordSort")?.value||"registration";
  if (sort==="studentId") participants.sort((a,b)=>a.studentId.localeCompare(b.studentId,"ko"));
  else if(sort==="correct") participants.sort((a,b)=>calc.stats.get(b.id).correct-calc.stats.get(a.id).correct);
  else participants.sort((a,b)=>a.registrationOrder-b.registrationOrder);
  const headers=s.questions.map(q=>`<th>${q.questionNumber}번</th>`).join("");
  const rows=participants.map(p=>{
    const st=calc.stats.get(p.id);
    const cells=s.questions.map(q=>{
      const state=s.answers[q.id]?.[p.id]||null;
      const label=state==="correct"?"O":state==="wrong"?"X":"-";
      return `<td><button class="record-cell ${state==="correct"?"correct":state==="wrong"?"wrong":"ungraded"}" data-action="toggle-answer" data-participant="${p.id}" data-question="${q.id}" title="정오답 변경">${label}</button></td>`;
    }).join("");
    return `<tr><td>${String(p.participantNumber).padStart(2,"0")}</td><td>${escapeHtml(p.studentId)}</td><td class="name-col">${escapeHtml(p.name)}</td>${cells}<td>${st.correct}</td><td>${st.wrong}</td><td>${st.ungraded}</td><td>${calc.ranks.get(p.id)}위</td></tr>`;
  }).join("");
  $("#app").innerHTML=`<div class="page-wide">
    <div class="toolbar"><h2 style="margin:0">${sessionLabel(s.id)} 전체 채점 기록</h2>
      <input type="search" id="recordSearch" value="${escapeHtml(searchValue)}" placeholder="학번 또는 이름 검색">
      <select id="recordSort"><option value="registration">등록 순서</option><option value="studentId">학번순</option><option value="correct">정답 개수순</option></select>
      <button id="undoRecord" ${undoStack.length?"":"disabled"}>마지막 수정 취소</button>
      <button data-action="download-csv" data-id="${s.id}">CSV 다운로드</button>
      <button data-view-action="grading">채점 화면으로 돌아가기</button>
    </div>
    <div class="records-table-wrap"><table><thead><tr><th>번호</th><th>학번</th><th>이름</th>${headers}<th>정답 수</th><th>오답 수</th><th>미채점</th><th>순위</th></tr></thead><tbody>${rows||`<tr><td colspan="${4+s.questions.length+3}">참가자가 없습니다.</td></tr>`}</tbody></table></div>
  </div>`;
  $("#recordSort").value=sort;
}

function renderResults() {
  const s=activeSession(), calc=calculateStats(s);
  const completed=s.questions.filter(q=>s.answers[q.id]?.graded).length;
  const ungraded=s.questions.length-completed;
  const ties=[...new Set(calc.sorted.map(p=>calc.stats.get(p.id).correct).filter((v,i,a)=>a.filter(x=>x===v).length>1))];
  $("#app").innerHTML=`<div class="page">
    <div class="section">
      <h2>${sessionLabel(s.id)} 최종 결과</h2>
      <div class="meta-grid"><div>전체 참가자<strong>${s.participants.length}명</strong></div><div>전체 문제<strong>${s.questions.length}개</strong></div><div>채점 완료<strong>${completed}개</strong></div><div>미채점<strong>${ungraded}개</strong></div><div>동점자<strong>${ties.length?"있음":"없음"}</strong></div><div>결과 상태<strong>${s.finalizedAt?"확정됨":"미확정"}</strong></div></div>
      <p>마지막 저장: ${formatDateTime(s.updatedAt)}</p>
      <div class="table-wrap"><table><thead><tr><th>실제 순위</th><th>학번</th><th>이름</th><th>정답 수</th><th>오답 수</th><th>미채점 수</th><th>정답률</th><th>수상 순위</th></tr></thead><tbody>
      ${calc.sorted.map(p=>{
        const st=calc.stats.get(p.id), rank=calc.ranks.get(p.id);
        const award=s.awardRanks[p.id];
        return `<tr class="${rank===1?"rank-top-1":rank===2?"rank-top-2":rank===3?"rank-top-3":""}"><td>${rank}위</td><td>${escapeHtml(p.studentId)}</td><td class="name-col">${escapeHtml(p.name)}</td><td>${st.correct}</td><td>${st.wrong}</td><td>${st.ungraded}</td><td>${st.rate===null?"-":st.rate.toFixed(1)+"%"}</td><td>${award?award+"등":"-"}</td></tr>`;
      }).join("")}
      </tbody></table></div>
    </div>
    <div class="button-row">
      <button class="primary" id="finalizeResult">최종 결과 확정 및 저장</button>
      <button data-action="download-csv" data-id="${s.id}">CSV 다운로드</button>
      <button data-action="download-json" data-id="${s.id}">JSON 백업 다운로드</button>
      <button data-view-action="records">채점 기록 수정</button>
      <button id="tieBreak">추가 문제 진행</button>
      <button id="setAwardRanks">수상 순위 지정</button>
      <button data-view-action="main">메인 화면으로 이동</button>
    </div>
  </div>`;
}

function showView(view) {
  currentView=view;
  if (view==="grading" && activeSession().status==="configured") activeSession().status="in_progress";
  render();
  window.scrollTo({top:0,behavior:"auto"});
}

function showToast(message) {
  const old=$("#toast");
  if (old) old.remove();
  const toast=document.createElement("div");
  toast.id="toast";
  toast.textContent=message;
  Object.assign(toast.style,{position:"fixed",right:"16px",bottom:"16px",zIndex:"120",background:"var(--main)",color:"#fff",padding:"10px 14px",maxWidth:"360px"});
  document.body.appendChild(toast);
  setTimeout(()=>toast.remove(),2600);
}

function showModal(title, body, actions) {
  $("#modalTitle").textContent=title;
  $("#modalBody").innerHTML=body;
  $("#modalActions").innerHTML="";
  for (const action of actions) {
    const b=document.createElement("button");
    b.textContent=action.label;
    if(action.primary)b.classList.add("primary");
    if(action.danger)b.classList.add("danger");
    b.onclick=()=>{ if(action.action) action.action(); };
    $("#modalActions").appendChild(b);
  }
  $("#modalBackdrop").classList.remove("hidden");
}

function closeModal() { $("#modalBackdrop").classList.add("hidden"); }

function parseBulk(text) {
  const lines=text.split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  const parsed=[], errors=[];
  for(let i=0;i<lines.length;i++) {
    const normalized=lines[i].replace(/,/g," ").replace(/\t/g," ").replace(/\s+/g," ").trim();
    const parts=normalized.split(" ");
    if(parts.length!==2) { errors.push(`${i+1}번째 줄: 학번과 이름은 두 열로 입력해야 합니다.`); continue; }
    const [studentId,name]=parts;
    if(!/^\d{5}$/.test(studentId)) errors.push(`${i+1}번째 줄: 학번은 5자리 숫자여야 합니다.`);
    if(!name) errors.push(`${i+1}번째 줄: 이름이 필요합니다.`);
    if(/^\d{5}$/.test(studentId)&&name) parsed.push({studentId,name});
  }
  return {parsed,errors};
}

function validateParticipant(studentId,name,s,excludeId) {
  if(!/^\d{5}$/.test(studentId)) return "학번은 5자리 숫자여야 합니다.";
  if(!name.trim()) return "이름을 입력하세요.";
  if(s.participants.some(p=>p.id!==excludeId&&p.studentId===studentId)) return "같은 타임에 이미 등록된 학번입니다.";
  return "";
}

function addParticipant(studentId,name) {
  const s=activeSession();
  const error=validateParticipant(studentId,name,s);
  if(error) { showToast(error); return false; }
  s.participants.push({id:uid("p"),participantNumber:s.participants.length+1,studentId,name:name.trim(),registrationOrder:s.participants.length+1,createdAt:nowISO()});
  s.updatedAt=nowISO();
  if(s.status==="unconfigured"&&s.questions.length) s.status="configured";
  scheduleSave(); renderSettings(); return true;
}

function editParticipant(p) {
  showModal("참가자 수정", `<div class="form-grid full"><label class="field">학번<input id="editStudentId" value="${escapeHtml(p.studentId)}"></label><label class="field">이름<input id="editName" value="${escapeHtml(p.name)}"></label></div>`,
    [{label:"취소",action:closeModal},{label:"수정 저장",primary:true,action:()=>{
      const sid=$("#editStudentId").value.trim(), name=$("#editName").value.trim();
      const error=validateParticipant(sid,name,activeSession(),p.id);
      if(error){showToast(error);return;}
      p.studentId=sid;p.name=name;p.registrationOrder=p.registrationOrder||p.participantNumber;p.updatedAt=nowISO();
      activeSession().updatedAt=nowISO();scheduleSave();closeModal();render();
    }}]);
}

function deleteParticipant(p) {
  showModal("참가자 삭제 확인", `<p>${escapeHtml(p.name)} 참가자와 모든 채점 기록을 삭제합니다.</p><p>이 작업은 되돌릴 수 없습니다.</p>`,
    [{label:"취소",action:closeModal},{label:"삭제",danger:true,action:()=>{
      const s=activeSession();
      s.participants=s.participants.filter(x=>x.id!==p.id);
      s.participants.forEach((x,i)=>{x.participantNumber=i+1;if(!x.registrationOrder)x.registrationOrder=i+1;});
      for(const qid of Object.keys(s.answers)) delete s.answers[qid][p.id];
      for(const qid of Object.keys(s.draftSelections)) s.draftSelections[qid]=s.draftSelections[qid].filter(id=>id!==p.id);
      delete s.awardRanks[p.id];s.updatedAt=nowISO();scheduleSave();closeModal();render();
    }}]);
}

function filterParticipantTable() {
  if(currentView!=="settings")return;
  const search=$("#participantSearch")?.value.trim().toLower();
  const s=activeSession();
  const sorted=[...s.participants].sort(participantSort==="studentId"?((a,b)=>a.studentId.localeCompare(b.studentId,"ko")):((a,b)=>a.registrationOrder-b.registrationOrder));
  const rows=sorted.filter(p=>!search||p.studentId.includes(search)||p.name.toLowerCase().includes(search)).map(p=>`<tr>
    <td>${String(p.participantNumber).padStart(2,"0")}</td><td>${escapeHtml(p.studentId)}</td><td class="name-col">${escapeHtml(p.name)}</td>
    <td><div class="table-actions"><button data-action="edit-participant" data-id="${p.id}">수정</button><button class="danger" data-action="delete-participant" data-id="${p.id}">삭제</button></div></td>
  </tr>`).join("");
  $("#participantRows").innerHTML=rows||`<tr><td colspan="4">검색 결과가 없습니다.</td></tr>`;
}

function confirmQuestionMove(targetId) {
  const s=activeSession(), current=currentQuestion(s), q=s.questions.find(x=>x.id===targetId);
  if(!q||q.id===current?.id){return;}
  const draft=s.draftSelections[current?.id]||[];
  const graded=s.answers[current?.id]?.graded;
  if(!graded && draft.length>0) {
    showModal("확정되지 않은 채점 선택", `<p>이전 선택을 저장하지 않은 채점 변경이 있습니다.</p>`,
      [{label:"이동 취소",action:closeModal},{label:"취소 후 이동",action:()=>{s.draftSelections[current.id]=[];closeModal();moveToQuestion(targetId);}},{label:"임시 저장 후 이동",action:()=>{scheduleSave();closeModal();moveToQuestion(targetId);}},{label:"확정 후 이동",primary:true,action:()=>{confirmGrade(false);closeModal();moveToQuestion(targetId);}}]);
  } else moveToQuestion(targetId);
}

function moveToQuestion(id) {
  const s=activeSession(); s.currentQuestionId=id;
  if(!s.draftSelections[id]) s.draftSelections[id]=[];
  s.updatedAt=nowISO();scheduleSave();renderGrading();
}

function confirmGrade(moveNext=true) {
  const s=activeSession(), q=currentQuestion(s);
  if(!q||s.status==="finished") return;
  const selected=new Set(s.draftSelections[q.id]||[]);
  if(selected.size===0) {
    showModal("전원 오답 처리 확인", `<p>선택된 정답자가 없습니다. 모든 참가자를 오답으로 채점하시겠습니까?</p>`,
      [{label:"취소",action:closeModal},{label:"전원 오답 확정",primary:true,action:()=>{closeModal();commitGrade(q,selected,moveNext);}}]);
  } else commitGrade(q,selected,moveNext);
}

function commitGrade(q,selected,moveNext) {
  const s=activeSession();
  if(s.answers[q.id]?.graded) {
    showToast("이미 채점 완료된 문제입니다.");
  }
  if(!s.answers[q.id]) s.answers[q.id]={questionId:q.id,graded:false,updatedAt:null};
  s.answers[q.id].graded=true;s.answers[q.id].updatedAt=nowISO();
  for(const p of s.participants) s.answers[q.id][p.id]=selected.has(p.id)?"correct":"wrong";
  s.draftSelections[q.id]=[...selected];
  s.finalizedAt=null;s.updatedAt=nowISO();scheduleSave();
  const index=s.questions.findIndex(x=>x.id===q.id);
  if(moveNext && index<s.questions.length-1) { s.currentQuestionId=s.questions[index+1].id;s.draftSelections[s.currentQuestionId]=[];renderGrading(); }
  else if(moveNext) { s.status="finished";renderResults();showToast("마지막 문제 채점이 완료되었습니다."); }
  else renderGrading();
  const search=$("#gradingSearch"); if(search) search.value="";
  if($("#gradingSave")) $("#gradingSave").textContent="저장 요청됨";
}

function toggleParticipantSelection(pid) {
  const s=activeSession(),q=currentQuestion(s); if(!q)return;
  const set=new Set(s.draftSelections[q.id]||[]);
  if(set.has(pid))set.delete(pid);else set.add(pid);
  s.draftSelections[q.id]=[...set];s.updatedAt=nowISO();scheduleSave();renderParticipantList();
  if(currentView==="grading") renderRankingOnly();
}

function renderRankingOnly() {
  const s=activeSession(),calc=calculateStats(s);
  const tbody=$("#app .ranking-table tbody");
  if(!tbody)return;
  const counts={};
  for(const p of calc.sorted){const r=calc.ranks.get(p.id);counts[r]=(counts[r]||0)+1;}
  tbody.innerHTML=calc.sorted.map(p=>{
    const st=calc.stats.get(p.id),rank=calc.ranks.get(p.id);
    const cls=rank===1?"rank-top-1":rank===2?"rank-top-2":rank===3?"rank-top-3":"";
    return `<tr class="${cls}"><td>${rank}위</td><td>${escapeHtml(p.studentId)}</td><td class="name-col">${escapeHtml(p.name)}</td><td>${st.correct}</td></tr>`;
  }).join("");
}

function csvSafe(value) {
  let text=value==null?"":String(value);
  if(/^[=+\-@\t\r]/.test(text)) text="'"+text;
  text=text.replace(/"/g,'""');
  return `"${text}"`;
}

function timestampForFile() {
  const d=new Date();
  const pad=n=>String(n).padStart(2,"0");
  return `${d.getFullYear()}${pad(d.getMonth()+1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function downloadBlob(filename,content,type) {
  const blob=new Blob([content],{type});
  const url=URL.createObjectURL(blob),a=document.createElement("a");
  a.href=url;a.download=filename;document.body.appendChild(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

function buildCSV(s) {
  const calc=calculateStats(s);
  const tieAnswerHeaders=s.tieBreakQuestions.map((q,i)=>`${i+1}번추가문제`);
  const headers=["타임","실제 순위","수상 순위","참가자 번호","학번","이름",...s.questions.map(q=>`${q.questionNumber}번`),"정답 수","오답 수","미채점 수","전체 문제 수","정답률","추가 문제 결과","최종 결과 확정 여부","다운로드 날짜 및 시간"];
  const now=nowISO();
  const rows=[headers,...s.participants.map(p=>{
    const st=calc.stats.get(p.id),rank=calc.ranks.get(p.id),award=s.awardRanks[p.id]||"";
    const values=s.questions.map(q=>{
      const state=s.answers[q.id]?.[p.id];
      return state==="correct"?"O":state==="wrong"?"X":"미채점";
    });
    const tie=s.tieBreakAnswers&&s.tieBreakAnswers[p.id] ? s.tieBreakQuestions.map(q=>s.tieBreakAnswers[p.id]?.[q.id]==="correct"?"O":s.tieBreakAnswers[p.id]?.[q.id]==="wrong"?"X":"미채점").join(" / ") : "";
    return [sessionLabel(s.id),rank+"위",award?award+"등":"",p.participantNumber,p.studentId,p.name,...values,st.correct,st.wrong,st.ungraded,s.questions.length,st.rate===null?"":st.rate.toFixed(1)+"%",tie,s.finalizedAt?"확정":"미확정",now];
  })];
  return "\ufeff"+rows.map(row=>row.map(csvSafe).join(",")).join("\r\n");
}

function downloadCSV(id) {
  if(id==="all") {
    const max=Math.max(appData.sessions.round1.questions.length,appData.sessions.round2.questions.length);
    const headers=["타임","실제 순위","수상 순위","참가자 번호","학번","이름",...Array.from({length:max},(_,i)=>`${i+1}번`),"정답 수","오답 수","미채점 수","전체 문제 수","정답률","추가 문제 결과","최종 결과 확정 여부","다운로드 날짜 및 시간"];
    const now=nowISO(),rows=[headers];
    for(const sid of ["round1","round2"]) {
      const s=appData.sessions[sid],calc=calculateStats(s);
      for(const p of s.participants) {
        const st=calc.stats.get(p.id),rank=calc.ranks.get(p.id),award=s.awardRanks[p.id]||"";
        const values=s.questions.map(q=>{const state=s.answers[q.id]?.[p.id];return state==="correct"?"O":state==="wrong"?"X":"미채점";});
        while(values.length<max)values.push("");
        const tie=s.tieBreakQuestions.map(q=>s.tieBreakAnswers[p.id]?.[q.id]==="correct"?"O":s.tieBreakAnswers[p.id]?.[q.id]==="wrong"?"X":"미채점").join(" / ");
        rows.push([sessionLabel(s.id),rank+"위",award?award+"등":"",p.participantNumber,p.studentId,p.name,...values,st.correct,st.wrong,st.ungraded,s.questions.length,st.rate===null?"":st.rate.toFixed(1)+"%",tie,s.finalizedAt?"확정":"미확정",now]);
      }
    }
    downloadBlob(`골든벨_전체결과_${timestampForFile()}.csv`,"\ufeff"+rows.map(row=>row.map(csvSafe).join(",")).join("\r\n"),"text/csv;charset=utf-8");
  } else {
    const s=appData.sessions[id];
    downloadBlob(`골든벨_${sessionLabel(id)}_${s.finalizedAt?"최종결과":"채점기록"}_${timestampForFile()}.csv`,buildCSV(s),"text/csv;charset=utf-8");
  }
  showToast("CSV 파일을 다운로드했습니다.");
}

function snapshotForDownload(id) {
  if(id==="all") return {schemaVersion:SCHEMA_VERSION,backupType:"all",createdAt:nowISO(),data:appData};
  const s=appData.sessions[id];
  return {schemaVersion:SCHEMA_VERSION,backupType:id,createdAt:nowISO(),data:s};
}

function downloadJSON(id) {
  const backup=snapshotForDownload(id);
  downloadBlob(`골든벨_${id==="all"?"전체":sessionLabel(id)}_백업_${timestampForFile()}.json`,JSON.stringify(backup,null,2),"application/json;charset=utf-8");
  showToast("JSON 백업을 다운로드했습니다.");
}

function restoreJSONFile(file) {
  const reader=new FileReader();
  reader.onload=()=>{
    try {
      const backup=JSON.parse(reader.result);
      if(!backup||backup.schemaVersion!==SCHEMA_VERSION)throw new Error("지원하지 않는 데이터 구조 버전입니다.");
      let candidate;
      if(backup.backupType==="all") {
        candidate=backup.data; validateData(candidate);
      } else if(backup.backupType==="round1"||backup.backupType==="round2") {
        const s=backup.data;
        candidate=JSON.parse(JSON.stringify(appData));
        candidate.sessions[backup.backupType]=s;
        validateData(candidate);
      } else throw new Error("백업 대상 타임 정보가 없습니다.");
      showModal("백업 복원 확인","<p>현재 데이터를 덮어쓰고 백업을 복원하시겠습니까?</p><p>복원 전에 현재 데이터를 JSON으로 백업할 수 있습니다.</p>",
        [{label:"복원 전 백업 다운로드",action:()=>downloadJSON("all")},{label:"취소",action:closeModal},{label:"덮어쓰기 복원",primary:true,action:()=>{
          appData=candidate;appData.revision=(appData.revision||0)+1;appData.lastSavedAt=nowISO();
          saveNow();closeModal();showView("main");showToast("JSON 백업을 복원했습니다.");
        }}]);
    } catch(error) {
      showModal("복원 실패",`<p>JSON 백업을 복원할 수 없습니다. 기존 데이터는 변경되지 않았습니다.</p><p class="error-list">${escapeHtml(error.message)}</p>`,[{label:"확인",action:closeModal}]);
    }
  };
  reader.onerror=()=>showToast("파일을 읽을 수 없습니다.");
  reader.readAsText(file);
}

function resetCurrentSession() {
  showModal("현재 타임 전체 초기화","<p>현재 타임의 참가자와 채점 기록을 모두 삭제합니다. 다른 타임은 유지됩니다.</p>",
    [{label:"취소",action:closeModal},{label:"먼저 JSON 백업 다운로드",action:()=>downloadJSON(activeSession().id)},{label:"초기화",danger:true,action:()=>{
      appData.sessions[activeSession().id]=emptySession(activeSession().id);scheduleSave();closeModal();showView("main");
    }}]);
}

function resetAll() {
  showModal("모든 타임 전체 초기화","<p>1타임과 2타임의 모든 데이터를 삭제합니다. 실행 전에 JSON 백업을 권장합니다.</p>",
    [{label:"취소",action:closeModal},{label:"먼저 JSON 백업 다운로드",action:()=>downloadJSON("all")},{label:"모두 초기화",danger:true,action:()=>{
      appData=emptyData();scheduleSave();closeModal();showView("main");
    }}]);
}

function resetRecordOnly() {
  showModal("채점 기록 초기화","<p>참가자 명단과 문제 수는 유지하고 채점 기록·추가 문제·수상 순위를 초기화합니다.</p>",
    [{label:"취소",action:closeModal},{label:"초기화",danger:true,action:()=>{
      const s=activeSession();s.answers={};s.draftSelections={};s.tieBreakQuestions=[];s.tieBreakAnswers={};s.awardRanks={};s.finalizedAt=null;s.status=s.participants.length&&s.questions.length?"configured":"unconfigured";s.updatedAt=nowISO();scheduleSave();closeModal();render();
    }}]);
}

function setAwardRanks() {
  const s=activeSession();
  const options=s.participants.map(p=>`<option value="${p.id}" ${s.awardRanks[p.id]?"selected":""}>${escapeHtml(p.studentId)} ${escapeHtml(p.name)}</option>`).join("");
  showModal("수상 순위 직접 지정", `<p>참가자별로 수상 순위를 선택합니다.</p>
    <div class="form-grid full"><label class="field">1등 참가자<select id="award1">${options}</select></label><label class="field">2등 참가자<select id="award2">${options}</select></label><label class="field">3등 참가자<select id="award3">${options}</select></label></div>`,
    [{label:"취소",action:closeModal},{label:"수상 순위 저장",primary:true,action:()=>{
      const ids=["award1","award2","award3"].map(id=>$("#"+id).value);
      if(new Set(ids).size!==ids.length){showToast("동일한 수상 순위가 중복 지정되었습니다.");return;}
      s.awardRanks={};ids.forEach((pid,i)=>{if(pid)s.awardRanks[pid]=i+1;});
      s.updatedAt=nowISO();scheduleSave();closeModal();renderResults();
    }}]);
}

function addTieBreak() {
  const s=activeSession(),calc=calculateStats(s);
  const best=Math.max(...calc.sorted.map(p=>calc.stats.get(p.id).correct));
  const targets=calc.sorted.filter(p=>calc.stats.get(p.id).correct===best);
  if(targets.length<2){showToast("동점자가 없어 추가 문제 대상이 없습니다.");return;}
  showModal("동점자 추가 문제",`<p>현재 최고 정답자 ${targets.length}명을 대상으로 추가 문제를 진행합니다.</p><p>${targets.map(p=>escapeHtml(p.name)).join(", ")}</p>`,
    [{label:"취소",action:closeModal},{label:"추가 문제 생성",primary:true,action:()=>{
      const id=uid("tb"),number=s.tieBreakQuestions.length+1;
      s.tieBreakQuestions.push({id,questionNumber:number,createdAt:nowISO(),targetIds:targets.map(p=>p.id)});
      s.tieBreakAnswers={};for(const p of targets)s.tieBreakAnswers[p.id]={};s.updatedAt=nowISO();scheduleSave();closeModal();
      showModal(`추가 문제 ${number}번 정답자 선택`, `<p>동점자만 선택하세요.</p><div>${targets.map(p=>`<label style="display:block;padding:6px"><input type="checkbox" class="tieCheck" data-pid="${p.id}"> ${escapeHtml(p.studentId)} ${escapeHtml(p.name)}</label>`).join("")}</div>`,
        [{label:"취소",action:closeModal},{label:"기록 저장",primary:true,action:()=>{
          for(const p of targets){const checked=$(`.tieCheck[data-pid="${p.id}"]`).checked;s.tieBreakAnswers[p.id][id]=checked?"correct":"wrong";}
          s.updatedAt=nowISO();scheduleSave();closeModal();renderResults();
        }}]);
    }}]);
}

document.addEventListener("click",(event)=>{
  const nav=event.target.closest("[data-view]");
  if(nav){showView(nav.dataset.view);return;}
  const viewAction=event.target.closest("[data-view-action]");
  if(viewAction){showView(viewAction.dataset.viewAction);return;}

  const actionEl=event.target.closest("[data-action]");
  if(actionEl){
    const action=actionEl.dataset.action,id=actionEl.dataset.id;
    if(action==="new-round"||action==="edit-round"){appData.activeSessionId=id;showView("settings");}
    if(action==="start-round"||action==="continue-round"){appData.activeSessionId=id;const s=activeSession();if(s.participants.length&&s.questions.length)s.status="in_progress";scheduleSave();showView("grading");}
    if(action==="open-records"){appData.activeSessionId=id;showView("records");}
    if(action==="open-results"){appData.activeSessionId=id;showView("results");}
    if(action==="download-csv"){downloadCSV(id);}
    if(action==="download-csv-all"){downloadCSV("all");}
    if(action==="download-json"){downloadJSON(id||"all");}
    if(action==="restore-json"){$("#jsonFileInput").click();}
    if(action==="reset-all")resetAll();
    if(action==="manual-save")saveNow({manual:true});
    if(action==="edit-participant"){const p=activeSession().participants.find(x=>x.id===id);if(p)editParticipant(p);}
    if(action==="delete-participant"){const p=activeSession().participants.find(x=>x.id===id);if(p)deleteParticipant(p);}
    if(action==="toggle-answer"){
      const s=activeSession(),pid=actionEl.dataset.participant,qid=actionEl.dataset.question;
      if(!s.answers[qid])s.answers[qid]={questionId:qid,graded:false,updatedAt:nowISO()};
      const old=s.answers[qid][pid]||null;
      undoStack.push({qid,pid,old});
      s.answers[qid][pid]=old==="correct"?"wrong":"correct";
      s.answers[qid].graded=true;s.answers[qid].updatedAt=nowISO();s.finalizedAt=null;s.updatedAt=nowISO();scheduleSave();renderRecords();
    }
    return;
  }

  const participantRow=event.target.closest(".participant-row");
  if(participantRow){toggleParticipantSelection(participantRow.dataset.participantId);return;}
});

document.addEventListener("input",(event)=>{
  if(event.target.id==="gradingSearch"){renderParticipantList();}
  if(event.target.id==="recordSearch"){renderRecords();}
  if(event.target.id==="participantSearch"){filterParticipantTable();}
  if(event.target.id==="bulkText") {
    const result=parseBulk(event.target.value);
    $("#bulkPreview").textContent=`등록 예정 인원: ${result.parsed.length}명${result.errors.length?` · 오류 ${result.errors.length}건`:""}`;
  }
});

document.addEventListener("change",(event)=>{
  if(event.target.id==="participantSort"){participantSort=event.target.value;renderSettings();}
  if(event.target.id==="gradingSort"){renderParticipantList();}
  if(event.target.id==="recordSort"){renderRecords();}
  if(event.target.id==="questionJump"){confirmQuestionMove(event.target.value);}
  if(event.target.id==="jsonFileInput"){const file=event.target.files[0];if(file)restoreJSONFile(file);event.target.value="";}
});

document.addEventListener("submit",(event)=>event.preventDefault());

document.addEventListener("DOMContentLoaded",()=>{
  loadData();render();
});

$("#mainNav").addEventListener("click",(event)=>{
  const button=event.target.closest("button[data-view]");
  if(button)showView(button.dataset.view);
});

document.addEventListener("click",(event)=>{
  const id=event.target.id;
  if(id==="addParticipant"){
    const sid=$("#studentId").value.trim(),name=$("#participantName").value.trim();
    if(addParticipant(sid,name)){const sidInput=$("#studentId"),nameInput=$("#participantName");nameInput.value="";sidInput.value="";sidInput.focus();}
  }
  if(id==="bulkPreviewButton"){
    const result=parseBulk($("#bulkText").value);
    $("#bulkPreview").textContent=`등록 예정 인원: ${result.parsed.length}명`;
    $("#bulkErrors").textContent=result.errors.join("\n");
  }
  if(id==="bulkAdd"){
    const s=activeSession(),result=parseBulk($("#bulkText").value);
    if(result.errors.length){$("#bulkErrors").textContent=result.errors.join("\n");showToast("목록 오류를 수정한 뒤 다시 시도하세요.");return;}
    const existing=new Set(s.participants.map(p=>p.studentId)),duplicates=[],toAdd=[];
    for(const p of result.parsed){if(existing.has(p.studentId)||toAdd.some(x=>x.studentId===p.studentId))duplicates.push(p.studentId);else toAdd.push(p);}
    if(duplicates.length){$("#bulkErrors").textContent=`중복 학번: ${duplicates.join(", ")}`;return;}
    for(const p of toAdd)s.participants.push({id:uid("p"),participantNumber:s.participants.length+1,studentId:p.studentId,name:p.name,registrationOrder:s.participants.length+1,createdAt:nowISO()});
    if(toAdd.length){s.updatedAt=nowISO();if(s.questions.length)s.status=s.status==="unconfigured"?"configured":s.status;$("#bulkText").value="";$("#bulkPreview").textContent="등록 예정 인원: 0명";$("#bulkErrors").textContent="";scheduleSave();renderSettings();showToast(`${toAdd.length}명을 일괄 등록했습니다.`);}
  }
  if(id==="saveQuestionCount"){
    const count=Number($("#questionCount").value),s=activeSession();
    if(!Number.isInteger(count)||count<1){showToast("전체 문제 수는 양의 정수여야 합니다.");return;}
    if(count<s.questions.length){showModal("채점한 문제 삭제 확인",`<p>${s.questions.length-count}개 문제를 삭제하면 참가자의 정답 개수와 순위에 영향을 줄 수 있습니다.</p>`,
      [{label:"취소",action:closeModal},{label:"삭제하고 적용",danger:true,action:()=>{setQuestionCount(s,count);scheduleSave();closeModal();renderSettings();}}]);}
    else {setQuestionCount(s,count);scheduleSave();renderSettings();}
  }
  if(id==="saveSettings"||id==="startFromSettings"){
    const s=activeSession();
    if(!s.participants.length){showToast("참가자를 한 명 이상 등록하세요.");return;}
    if(!s.questions.length){showToast("전체 문제 수를 설정하세요.");return;}
    s.status=id==="startFromSettings"?"in_progress":"configured";s.updatedAt=nowISO();scheduleSave();
    if(id==="startFromSettings")showView("grading");else showToast("설정을 저장했습니다.");
  }
  if(id==="backMain"){showView("main");}
  if(id==="resetCurrent"){resetCurrentSession();}
  if(id==="resetCurrentRecord"){resetRecordOnly();}
  if(id==="selectAll"){const s=activeSession(),q=currentQuestion(s);s.draftSelections[q.id]=s.participants.map(p=>p.id);scheduleSave();renderParticipantList();}
  if(id==="selectNone"){const s=activeSession(),q=currentQuestion(s);s.draftSelections[q.id]=[];scheduleSave();renderParticipantList();}
  if(id==="invertSelection"){const s=activeSession(),q=currentQuestion(s);const set=new Set(s.draftSelections[q.id]||[]);s.draftSelections[q.id]=s.participants.filter(p=>!set.has(p.id)).map(p=>p.id);scheduleSave();renderParticipantList();}
  if(id==="clearDraft"){const s=activeSession(),q=currentQuestion(s);s.draftSelections[q.id]=[];scheduleSave();renderParticipantList();}
  if(id==="prevQuestion"){const s=activeSession(),q=currentQuestion(s),i=s.questions.findIndex(x=>x.id===q.id);if(i>0)confirmQuestionMove(s.questions[i-1].id);}
  if(id==="confirmGrade"){confirmGrade(true);}
  if(id==="finishRound"){const s=activeSession();showModal("채점 종료 확인","<p>채점을 종료하면 최종 결과를 확인할 수 있습니다.</p>",[{label:"취소",action:closeModal},{label:"채점 종료",primary:true,action:()=>{s.status="finished";s.updatedAt=nowISO();scheduleSave();closeModal();showView("results");}}]);}
  if(id==="undoRecord"){const item=undoStack.pop();if(item){const s=activeSession();if(s.answers[item.qid]){if(item.old)s.answers[item.qid][item.pid]=item.old;else delete s.answers[item.qid][item.pid];}s.updatedAt=nowISO();scheduleSave();renderRecords();}}
  if(id==="finalizeResult"){
    const s=activeSession(),calc=calculateStats(s);
    const missing=s.questions.filter(q=>!s.answers[q.id]?.graded).length;
    if(missing){showModal("미채점 기록 확인",`<p>미채점 문제 또는 미채점 기록이 ${missing}개 있습니다. 그래도 최종 결과를 확정하시겠습니까?</p>`,[{label:"취소",action:closeModal},{label:"확정",primary:true,action:()=>{s.finalizedAt=nowISO();s.updatedAt=nowISO();scheduleSave();closeModal();renderResults();}}]);}
    else {s.finalizedAt=nowISO();s.updatedAt=nowISO();scheduleSave();showToast("최종 결과를 확정했습니다.");renderResults();}
  }
  if(id==="tieBreak"){addTieBreak();}
  if(id==="setAwardRanks"){setAwardRanks();}
});

document.addEventListener("keydown",(event)=>{
  const tag=event.target.tagName;
  if(event.key==="Enter" && event.target.id==="participantName" && currentView==="settings"){
    event.preventDefault();
    const sid=$("#studentId").value.trim(),name=$("#participantName").value.trim();
    if(addParticipant(sid,name)){ $("#participantName").value="";$("#studentId").value="";$("#studentId").focus(); }
    return;
  }
  if(["INPUT","TEXTAREA","SELECT"].includes(tag)||$("#modalBackdrop").className.indexOf("hidden")===-1)return;
  if(event.repeat && event.key==="Enter")return;
  if(currentView==="grading"){
    if(event.key==="Enter"){event.preventDefault();confirmGrade(true);}
    if(event.key==="ArrowLeft"){event.preventDefault();const s=activeSession(),q=currentQuestion(s),i=s.questions.findIndex(x=>x.id===q.id);if(i>0)confirmQuestionMove(s.questions[i-1].id);}
    if(event.key==="ArrowRight"){event.preventDefault();const s=activeSession(),q=currentQuestion(s),i=s.questions.findIndex(x=>x.id===q.id);if(i<s.questions.length-1)confirmQuestionMove(s.questions[i+1].id);}
    if(event.key==="Escape"){event.preventDefault();const s=activeSession(),q=currentQuestion(s);if(q){s.draftSelections[q.id]=[];scheduleSave();renderParticipantList();}}
  }
  if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==="s"){event.preventDefault();saveNow({manual:true});}
});

window.addEventListener("storage",(event)=>{
  if(event.key!==STORAGE_KEY||!event.newValue)return;
  try {
    const incoming=JSON.parse(event.newValue);validateData(incoming);
    if((incoming.revision||0)>(appData.revision||0)&&!conflictLocked){
      conflictLocked=true;
      showModal("데이터 충돌 감지","<p>다른 탭에서 더 최신의 데이터를 저장했습니다. 충돌하는 저장을 차단했습니다.</p>",
        [{label:"최신 데이터 불러오기",primary:true,action:()=>{appData=incoming;conflictLocked=false;closeModal();render();}}]);
    }
  } catch(error){conflictLocked=true;showModal("다른 탭 데이터 오류","<p>다른 탭의 저장 데이터를 읽을 수 없습니다. 충돌하는 저장을 차단했습니다.</p>",[{label:"확인",action:closeModal}]);}
});


// client.js — улучшенн// public/client.js
(() => {
  const wsProtocol = location.protocol === 'https:' ? 'wss' : 'ws';
  const socket = new WebSocket(`${wsProtocol}://${location.host}`);

  // state
  let wsId = null;
  let myPlayerId = null;
  let currentRoom = null;
  let me = { name: null, avatar: '' };
  let players = [];
  let phaseTimerInterval = null;

  // media
  let localAudioStream = null;
  let localCamStream = null;
  const peers = {};

  let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  const audioCtx = new (window.AudioContext || window.webkitAudioContext)();

  // UI elements
  const playerNameInput = document.getElementById('playerName');
  const changeNameBtn = document.getElementById('changeNameBtn');
  const roomsListEl = document.getElementById('roomsList');
  const refreshRoomsBtn = document.getElementById('refreshRooms');
  const createRoomBtn = document.getElementById('createRoomBtn');
  const lobbyEl = document.getElementById('lobby');
  const roomViewEl = document.getElementById('roomView');
  const roomTitleEl = document.getElementById('roomTitle');
  const roomStateEl = document.getElementById('roomState');
  const playersListEl = document.getElementById('playersList');
  const videoGridEl = document.getElementById('videoGrid');
  const chatLogEl = document.getElementById('chatLog');
  const chatInput = document.getElementById('chatInput');
  const sendChatBtn = document.getElementById('sendChat');
  const startGameBtn = document.getElementById('startGameBtn');
  const leaveBtn = document.getElementById('leaveBtn');
  const phaseNameEl = document.getElementById('phaseName');
  const phaseTimerEl = document.getElementById('phaseTimer');
  const roleInfoEl = document.getElementById('roleInfo');
  const yourRoleEl = document.getElementById('yourRole');
  const roleDescEl = document.getElementById('roleDesc');
  const actionButtonsEl = document.getElementById('actionButtons');
  const voteButtonsEl = document.getElementById('voteButtons');
  const voteStatusEl = document.getElementById('voteStatus');
  const micToggleBtn = document.getElementById('micToggle');
  const camToggleBtn = document.getElementById('camToggle');

  function send(type, payload = {}) { socket.send(JSON.stringify({ type, payload })); }
  function escapeHtml(s = '') { return String(s || '').replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m])); }

  socket.addEventListener('open', () => send('listRooms'));

  socket.addEventListener('message', async ev => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    const { type, payload } = msg;

    if (type === 'iceServers' && payload && payload.iceServers) {
      iceServers = payload.iceServers;
      console.log('Received iceServers from server:', iceServers);
      return;
    }

    if (type === 'connected') { wsId = payload.wsId; return; }
    if (type === 'roomsList') renderRooms(payload.rooms || []);
    if (type === 'roomCreated') { send('listRooms'); alert('Комната создана: ' + payload.roomId); }
    if (type === 'joined') {
      myPlayerId = payload.playerId;
      currentRoom = payload.roomId;
      showRoomView({ name: payload.roomName });
      setTimeout(()=> send('requestRoomState'), 200);
      return;
    }
    if (type === 'left') {
      myPlayerId = null;
      currentRoom = null;
      showLobby();
      send('listRooms');
      return;
    }
    if (type === 'playerList' || type === 'players') {
      const arr = (payload && payload.players) || [];
      if (arr) { players = arr; renderPlayers(players); }
      return;
    }
    if (type === 'roomState') {
      if (payload.room) { currentRoom = payload.room.id; showRoomView({ name: payload.room.name, state: payload.room.state }); }
      if (payload.players) { players = payload.players; renderPlayers(players); }
      if (payload.phaseEnd) startPhaseTimer(payload.phaseEnd);
      return;
    }
    if (type === 'roleAssigned') {
      if (payload.role) showRole(payload.role);
      if (payload.players) { players = payload.players; renderPlayers(players); }
      return;
    }
    if (type === 'chatMessage') { appendChat(payload); return; }
    if (type === 'nameChanged') { me.name = payload.name; appendSystemChat('Вы сменили ник: ' + payload.name); return; }
    if (type === 'error') {
      if (payload && payload.code === 'bad_password') alert('Неверный пароль комнаты');
      else if (payload && payload.code === 'already_in_room') alert('Вы уже в комнате. Сначала выйдите.');
      else alert(payload.message || 'Ошибка');
      return;
    }
    if (type === 'phaseStarted') { const { phase, endsAt } = payload; renderPhase(phase, endsAt); return; }
    if (type === 'nightResult') { const { victimId, protectedId } = payload; if (victimId) appendSystemChat('Ночью убит: ' + (players.find(p=>p.id===victimId)?.name || victimId)); else if (protectedId) appendSystemChat('Ночная атака была предотвращена доктором.'); else appendSystemChat('Ночь: никто не погиб.'); send('requestRoomState'); return; }
    if (type === 'commCheckResult') { appendSystemChat(`Проверка: игрок ${payload.checkedId} — роль: ${payload.role}`); return; }
    if (type === 'doctorProtectQueued') { appendSystemChat('Вы защитили игрока на ночь: ' + (players.find(p=>p.id===payload.targetId)?.name || payload.targetId)); return; }
    if (type === 'dayResult') { if (payload.executedId) appendSystemChat('Днём повесили: ' + (players.find(p=>p.id===payload.executedId)?.name || payload.executedId)); else appendSystemChat('Днём никто не был повешен.'); send('requestRoomState'); return; }
    if (type === 'voteUpdate') { voteStatusEl.textContent = `Голосов: ${payload.votesCount || 0} / ${payload.totalAlive || 0}`; return; }
    if (type === 'gameEnded') { appendSystemChat('Игра окончена. Победили: ' + payload.winner); return; }
    if (type === 'kicked') { alert('Вы были исключены'); send('leaveRoom'); myPlayerId = null; currentRoom = null; showLobby(); return; }

    if (type === 'signal' && payload) {
      await handleSignal(payload);
      return;
    }
  });

  /* UI & room logic */
  function renderRooms(rooms) {
    roomsListEl.innerHTML = '';
    rooms.forEach((r, idx) => {
      const el = document.createElement('div');
      el.className = 'room-card';
      el.style.animationDelay = `${Math.min(0.12 * idx, 0.9)}s`;
      const lock = r.private ? '<span class="lock">🔒</span>' : '';
      const adultBadge = r.adult ? '<span class="lock" style="color:#ff8a80;margin-left:8px">18+</span>' : '';
      const disabled = currentRoom ? 'disabled' : '';
      el.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center"><div><strong>${escapeHtml(r.name)}</strong><div class="meta">${r.players} игроков • ${escapeHtml(r.state)} ${lock} ${adultBadge}</div></div><div><button class="btn small join" data-id="${r.id}" data-private="${r.private ? '1' : '0'}" ${disabled}>Войти</button></div></div>`;
      roomsListEl.appendChild(el);
    });
    document.querySelectorAll('.join').forEach(btn => btn.onclick = () => {
      if (currentRoom) { alert('Сначала выйдите из текущей комнаты'); return; }
      const id = btn.dataset.id;
      const isPrivate = btn.dataset.private === '1';
      if (isPrivate) {
        const pw = prompt('Введите пароль комнаты:'); if (pw === null) return;
        joinRoom(id, pw);
      } else joinRoom(id);
    });
  }

  function showRoomView(r) {
    lobbyEl.classList.add('hidden');
    roomViewEl.classList.remove('hidden');
    roomTitleEl.textContent = r.name;
    roomStateEl.textContent = (r.state || 'Ожидание').toUpperCase();
  }
  function showLobby() {
    lobbyEl.classList.remove('hidden');
    roomViewEl.classList.add('hidden');
    playersListEl.innerHTML = '';
    videoGridEl.innerHTML = '';
    players = [];
    currentRoom = null; myPlayerId = null;
    cleanupPeers();
  }

  function renderPlayers(list) {
    playersListEl.innerHTML = '';
    voteButtonsEl.innerHTML = '';
    list.forEach(p => {
      const pi = document.createElement('div');
      pi.className = 'player-item';
      const isMe = p.id === myPlayerId;
      const aliveText = p.alive ? '' : '• 💀';

      let avatarHtml = '';
      if (p.avatar && typeof p.avatar === 'string' && p.avatar.startsWith('data:')) {
        avatarHtml = `<img src="${p.avatar}" style="width:48px;height:48px;border-radius:8px;object-fit:cover">`;
      } else if (p.avatar && p.avatar.length > 0) {
        avatarHtml = `<div class="avatar">${escapeHtml(p.avatar)}</div>`;
      } else {
        avatarHtml = `<div class="avatar">${escapeHtml((p.name||'')[0]||'?')}</div>`;
      }

      pi.innerHTML = `${avatarHtml}<div class="meta"><div style="font-weight:700" id="name-${p.id}">${escapeHtml(p.name)} ${isMe?'• (Вы)':''} ${aliveText}</div><div class="muted small" id="role-${p.id}">${p.role && isMe ? ' • ' + escapeHtml(p.role) : ''}</div></div><div style="text-align:right"><div class="small muted">${p.alive ? 'Жив' : 'Мёртв'}</div><div class="small" id="mic-${p.id}"></div></div>`;
      playersListEl.appendChild(pi);

      const vbtn = document.createElement('button');
      vbtn.className = 'vote-btn';
      vbtn.textContent = p.alive ? p.name : `${p.name} (мёртв)`;
      vbtn.disabled = !p.alive || !myPlayerId;
      vbtn.onclick = () => send('vote', { targetId: p.id });
      voteButtonsEl.appendChild(vbtn);
    });

    updateVideoGrid();
    establishPeerConnections();
  }

  function updateVideoGrid() {
    videoGridEl.innerHTML = '';
    const list = players.slice(0);
    if (myPlayerId && !list.find(p=>p.id===myPlayerId)) list.unshift({ id: myPlayerId, name: me.name || 'Вы', alive: true });
    list.forEach(p => {
      const thumb = document.createElement('div');
      thumb.className = 'video-thumb';
      thumb.id = `thumb-${p.id}`;
      thumb.innerHTML = `<video id="video-${p.id}" autoplay playsinline ${p.id === myPlayerId ? 'muted' : ''}></video><div class="label">${escapeHtml(p.name || (p.id === myPlayerId ? 'Вы' : 'Игрок'))} <span id="miclabel-${p.id}"></span></div>`;
      videoGridEl.appendChild(thumb);
      if (p.id === myPlayerId && localCamStream) {
        const v = document.getElementById(`video-${p.id}`);
        try { v.srcObject = localCamStream; } catch(e){}
      }
    });
  }

  function appendChat(obj) {
    if (!obj) return;
    const el = document.createElement('div');
    el.className = 'chat-entry';
    const time = new Date(obj.ts || Date.now()).toLocaleTimeString();
    el.innerHTML = `<div style="font-weight:700">${escapeHtml(obj.name)} <span class="muted small">${time}</span></div><div>${escapeHtml(obj.text)}</div>`;
    chatLogEl.appendChild(el);
    el.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }
  function appendSystemChat(text) { appendChat({ name: 'Система', text, ts: Date.now() }); }

  function renderPhase(phase, endsAt) {
    phaseNameEl.textContent = phase === 'night' ? 'Ночь' : phase === 'day' ? 'День' : phase;
    phaseNameEl.classList.remove('phase-anim'); void phaseNameEl.offsetWidth; phaseNameEl.classList.add('phase-anim');
    roomStateEl.textContent = (phase || '').toUpperCase();
    startPhaseTimer(endsAt);
    actionButtonsEl.innerHTML = '';
    voteStatusEl.textContent = '';
  }

  function showRole(role) {
    roleInfoEl.classList.remove('hidden'); yourRoleEl.textContent = `Роль: ${role}`; let desc='';
    if (role==='mafia') desc='Мафия: ночью голосуете за жертву.';
    if (role==='villager') desc='Мирный: обсуждайте и голосуйте днём.';
    if (role==='commissar') desc='Комиссар: ночью проверяете роль одного игрока.';
    if (role==='doctor') desc='Доктор: ночью можете защитить игрока — он не умрёт, если станет целью.';
    if (role==='jester') desc='Шут: ваша цель — быть повешенным. Если вас повесят, вы выигрываете.';
    roleDescEl.textContent = desc;
    displayRoleCard(role);
  }
  function displayRoleCard(role) {
    const div=document.createElement('div'); div.className='role-card';
    div.innerHTML=`<div class="role-inner"><div class="role-front">Ваша роль</div><div class="role-back">${escapeHtml(role)}</div></div>`;
    document.querySelector('.center-panel').prepend(div);
    setTimeout(()=>div.classList.add('flip'),150);
    setTimeout(()=>{ try{ div.remove(); }catch(e){} },7000);
  }

  function startPhaseTimer(endsAt) {
    clearInterval(phaseTimerInterval);
    phaseTimerInterval = setInterval(()=> {
      const left = endsAt - Date.now();
      if (left<=0){ phaseTimerEl.textContent='00:00'; clearInterval(phaseTimerInterval); return; }
      const s=Math.floor(left/1000); const m=Math.floor(s/60); const sec=String(s%60).padStart(2,'0');
      phaseTimerEl.textContent = `${String(m).padStart(2,'0')}:${sec}`;
    }, 300);
  }

  // UI actions
  refreshRoomsBtn.onclick = () => send('listRooms');
  createRoomBtn.onclick = () => openCreateModal();
  sendChatBtn.onclick = () => { const text = chatInput.value.trim(); if (!text) return; send('sendChat', { text }); appendChat({ name: me.name || 'Я', text, ts: Date.now() }); chatInput.value=''; };
  startGameBtn.onclick = () => send('startGame');

  leaveBtn.onclick = () => {
    if (!currentRoom) { showLobby(); return; }
    try { send('leaveRoom'); } catch (e) {}
    cleanupPeers();
    myPlayerId = null;
    currentRoom = null;
    showLobby();
    setTimeout(()=> send('listRooms'), 200);
  };

  playerNameInput.value = `Игрок${Math.floor(Math.random()*900)}`; me.name = playerNameInput.value;
  playerNameInput.addEventListener('change', e => me.name = e.target.value);
  changeNameBtn.onclick = () => {
    const newName = (playerNameInput.value || '').trim();
    if (!newName) return alert('Укажите непустой ник');
    send('changeName', { name: newName });
    me.name = newName;
  };

  function joinRoom(roomId, password) {
    if (currentRoom) { alert('Сначала выйдите из текущей комнаты'); return; }
    const name = (playerNameInput.value || '').trim() || `Игрок${Math.floor(Math.random()*900)}`;
    me.name = name;
    send('joinRoom', { roomId, name, avatar: me.avatar || '', password: password });
  }
  window.joinRoom = joinRoom;

  // Modal create
  function openCreateModal() {
    const modalCreate = document.getElementById('modalCreate');
    const createRoomName = document.getElementById('createRoomName');
    const createPrivateToggle = document.getElementById('createPrivateToggle');
    const createRoomPassword = document.getElementById('createRoomPassword');
    const pwLabel = document.getElementById('pwLabel');
    const createAdultToggle = document.getElementById('createAdultToggle');
    if (!modalCreate) return;
    createRoomName.value = `Комната ${Math.floor(Math.random()*900)}`;
    if (createPrivateToggle) createPrivateToggle.checked = false;
    if (createAdultToggle) createAdultToggle.checked = false;
    if (createRoomPassword) createRoomPassword.value = '';
    if (pwLabel) pwLabel.style.display = 'none';
    modalCreate.classList.remove('hidden');

    if (createPrivateToggle) createPrivateToggle.onchange = () => { if (pwLabel) pwLabel.style.display = createPrivateToggle.checked ? 'block' : 'none'; };
    const doCreateRoom = document.getElementById('doCreateRoom');
    const closeCreate = document.getElementById('closeCreate');
    if (closeCreate) closeCreate.onclick = () => modalCreate.classList.add('hidden');
    if (doCreateRoom) doCreateRoom.onclick = () => {
      const name = (createRoomName.value || '').trim() || `Комната ${Math.floor(Math.random()*900)}`;
      const password = (createPrivateToggle && createPrivateToggle.checked) ? (createRoomPassword.value || '') : '';
      const adult = (createAdultToggle && createAdultToggle.checked) ? true : false;
      send('createRoom', { name, password, adult });
      modalCreate.classList.add('hidden');
    };
  }
  window.openCreateModal = openCreateModal;

  // Profile modal
  (function setupProfileModal(){
    const modalProfile = document.getElementById('modalProfile');
    const profileName = document.getElementById('profileName');
    const avatarUpload = document.getElementById('avatarUpload');
    const avatarPreview = document.getElementById('avatarPreview');
    const saveProfile = document.getElementById('saveProfile');
    const closeProfile = document.getElementById('closeProfile');
    const avatarChoices = document.querySelectorAll('.avatar-choice');

    if (!modalProfile) return;
    profileName.value = me.name || '';

    avatarUpload.onchange = async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      if (file.size > 2 * 1024 * 1024) {
        alert('Аватар слишком большой (макс 2MB)');
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        me.avatar = reader.result;
        avatarPreview.innerHTML = `<img src="${me.avatar}" style="max-width:120px;border-radius:8px">`;
      };
      reader.readAsDataURL(file);
    };

    avatarChoices.forEach(btn => {
      btn.onclick = () => {
        me.avatar = btn.textContent.trim();
        avatarPreview.innerHTML = `<div style="font-size:30px">${escapeHtml(me.avatar)}</div>`;
      };
    });

    saveProfile.onclick = () => {
      const newName = (profileName.value || '').trim();
      if (newName) { me.name = newName; playerNameInput.value = newName; }
      if (currentRoom && myPlayerId) {
        send('updateProfile', { name: me.name, avatar: me.avatar });
      }
      modalProfile.classList.add('hidden');
    };
    closeProfile.onclick = () => modalProfile.classList.add('hidden');
  })();

  window.openProfile = () => {
    const modal = document.getElementById('modalProfile');
    if (modal) modal.classList.remove('hidden');
  };

  /* WebRTC helpers (kept minimal, same as before) */
  function createPeerConnection(peerId) {
    const pc = new RTCPeerConnection({ iceServers });
    pc.onicecandidate = ev => { if (ev.candidate) send('signal', { to: peerId, candidate: ev.candidate }); };
    pc.ontrack = ev => {
      const stream = ev.streams && ev.streams[0];
      if (!stream) return;
      let audioEl = document.getElementById(`audio-${peerId}`);
      if (!audioEl) {
        audioEl = document.createElement('audio');
        audioEl.id = `audio-${peerId}`;
        audioEl.autoplay = true;
        audioEl.playsInline = true;
        audioEl.controls = false;
        audioEl.style.display = 'none';
        document.body.appendChild(audioEl);
      }
      audioEl.srcObject = stream;
      try { audioEl.play().catch(()=>{}); } catch(e){}
      const vid = document.getElementById(`video-${peerId}`);
      if (vid) try { vid.srcObject = stream; } catch(e){}
      try { createRemoteAnalyser(peerId, stream); } catch(e){}
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed' || pc.connectionState === 'disconnected') {
        try { pc.close(); } catch(e){}
        delete peers[peerId];
        const audio = document.getElementById(`audio-${peerId}`); if (audio) audio.remove();
        const vid = document.getElementById(`video-${peerId}`); if (vid) vid.srcObject = null;
        const thumb = document.getElementById(`thumb-${peerId}`); if (thumb) thumb.remove();
      }
    };
    peers[peerId] = { pc, createdAt: Date.now() };
    return pc;
  }

  function addLocalTracksToPc(pc) {
    if (!pc) return;
    if (localAudioStream) {
      const existingAudio = pc.getSenders().some(s => s.track && s.track.kind === 'audio');
      if (!existingAudio) localAudioStream.getTracks().forEach(t => pc.addTrack(t, localAudioStream));
    }
    if (localCamStream) {
      const existingVideo = pc.getSenders().some(s => s.track && s.track.kind === 'video');
      if (!existingVideo) localCamStream.getTracks().forEach(t => pc.addTrack(t, localCamStream));
    }
  }

  async function negotiateWithPeer(peerId) {
    const entry = peers[peerId];
    if (!entry) return;
    const pc = entry.pc;
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      send('signal', { to: peerId, offer });
    } catch (err) {
      console.error('Negotiation error with', peerId, err);
    }
  }

  function establishPeerConnections(forceInitiate=false) {
    if (!currentRoom || !players) return;
    updateVideoGrid();
    for (const p of players) {
      if (p.id === myPlayerId) continue;
      if (peers[p.id]) continue;
      const pc = createPeerConnection(p.id);
      addLocalTracksToPc(pc);
      const shouldInitiate = myPlayerId && p.id && (myPlayerId < p.id || forceInitiate);
      if (shouldInitiate) negotiateWithPeer(p.id);
    }
  }

  async function handleSignal(payload) {
    const from = payload.from;
    if (!from) return;
    if (!currentRoom) return;
    if (!peers[from]) createPeerConnection(from);
    const pc = peers[from].pc;
    if (!pc) return;
    try {
      if (payload.offer) {
        await pc.setRemoteDescription(new RTCSessionDescription(payload.offer));
        addLocalTracksToPc(pc);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        send('signal', { to: from, answer });
      } else if (payload.answer) {
        await pc.setRemoteDescription(new RTCSessionDescription(payload.answer));
      } else if (payload.candidate) {
        try { await pc.addIceCandidate(new RTCIceCandidate(payload.candidate)); } catch (e) { console.warn('addIceCandidate failed', e); }
      }
    } catch (err) {
      console.error('Signal handling error', err);
    }
  }

  function createLocalAnalyser(stream) {
    try {
      const src = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser(); analyser.fftSize = 1024;
      src.connect(analyser);
      const data = new Float32Array(analyser.fftSize);
      function tick() {
        analyser.getFloatTimeDomainData(data);
        let sum = 0; for (let i=0;i<data.length;i++) sum += data[i]*data[i];
        const rms = Math.sqrt(sum/data.length);
        const speaking = rms > 0.01;
        const micLabel = document.getElementById(`miclabel-${myPlayerId}`);
        const micBadge = document.getElementById(`mic-${myPlayerId}`);
        if (micLabel) micLabel.textContent = speaking ? '🔴' : '';
        if (micBadge) micBadge.textContent = speaking ? '🎙️' : '';
        requestAnimationFrame(tick);
      }
      tick();
    } catch (e) { console.warn('local analyser error', e); }
  }

  function createRemoteAnalyser(peerId, stream) {
    try {
      const src = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser(); analyser.fftSize = 1024;
      src.connect(analyser);
      const data = new Float32Array(analyser.fftSize);
      let lastSpoke = 0;
      function tick() {
        analyser.getFloatTimeDomainData(data);
        let sum = 0; for (let i=0;i<data.length;i++) sum += data[i]*data[i];
        const rms = Math.sqrt(sum/data.length);
        const speaking = rms > 0.008;
        const micLabel = document.getElementById(`miclabel-${peerId}`);
        const micBadge = document.getElementById(`mic-${peerId}`);
        if (speaking) { if (micLabel) micLabel.textContent = '🔴'; if (micBadge) micBadge.textContent = '🎙️'; lastSpoke = Date.now(); }
        else { if (Date.now()-lastSpoke > 600) { if (micLabel) micLabel.textContent = ''; if (micBadge) micBadge.textContent = ''; } }
        requestAnimationFrame(tick);
      }
      tick();
    } catch (e) { console.warn('remote analyser error', e); }
  }

  async function attachLocalTracksToPeers() {
    for (const peerId of Object.keys(peers)) {
      const pc = peers[peerId].pc;
      if (!pc) continue;
      addLocalTracksToPc(pc);
      await negotiateWithPeer(peerId);
    }
  }

  async function startMic() {
    if (localAudioStream) return localAudioStream;
    try {
      localAudioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      createLocalAnalyser(localAudioStream);
      micToggleBtn.textContent = '🎤 Выключить микрофон';
      micToggleBtn.dataset.enabled = '1';
      await attachLocalTracksToPeers();
      return localAudioStream;
    } catch (err) {
      alert('Ошибка доступа к микрофону: ' + (err.message || err));
      micToggleBtn.dataset.enabled='0';
      return null;
    }
  }

  async function stopMic() {
    if (!localAudioStream) return;
    localAudioStream.getTracks().forEach(t => t.stop());
    localAudioStream = null;
    micToggleBtn.textContent = '🎤 Вкл/Выкл';
    micToggleBtn.dataset.enabled = '0';
  }

  async function startCamera() {
    if (localCamStream) return localCamStream;
    try {
      localCamStream = await navigator.mediaDevices.getUserMedia({ video: true });
      camToggleBtn.textContent = '📷 Выключить камеру';
      camToggleBtn.dataset.enabled = '1';
      const myVideo = document.getElementById(`video-${myPlayerId}`);
      if (myVideo) try { myVideo.srcObject = localCamStream; } catch(e){}
      await attachLocalTracksToPeers();
      return localCamStream;
    } catch (err) {
      alert('Ошибка доступа к камере: ' + (err.message || err));
      camToggleBtn.dataset.enabled='0';
      return null;
    }
  }

  async function stopCamera() {
    if (!localCamStream) return;
    localCamStream.getTracks().forEach(t => t.stop());
    localCamStream = null;
    camToggleBtn.textContent = '📷 Вкл/Выкл';
    camToggleBtn.dataset.enabled = '0';
  }

  micToggleBtn.onclick = async () => { if (micToggleBtn.dataset.enabled === '1') { await stopMic(); return; } await startMic(); };
  camToggleBtn.onclick = async () => { if (camToggleBtn.dataset.enabled === '1') { await stopCamera(); return; } await startCamera(); };

  function cleanupPeers() {
    for (const id in peers) {
      try { peers[id].pc.close(); } catch(e){}
      const audio = document.getElementById(`audio-${id}`); if (audio) audio.remove();
      const video = document.getElementById(`video-${id}`); if (video) video.srcObject = null;
      delete peers[id];
    }
    videoGridEl.innerHTML = '';
  }

  setTimeout(()=> send('listRooms'), 200);
  setInterval(()=> send('listRooms'), 9000);

  window.addEventListener('beforeunload', () => { for (const id in peers) { try { peers[id].pc.close(); } catch(e){} } });

})();

// This script runs in the VS Code session webview, where WebRTC is available.
export const groupTransport = String.raw`
function startGroupTransport(api, config) {
  const peers = new Map();
  const links = new Map();
  const state = document.getElementById('state');
  const label = document.getElementById('label');
  const detail = document.getElementById('detail');
  const peerLabel = document.getElementById('peer');
  let socket, retry, joined = false, attempts = 0, stopped = false;
  const status = (value, message) => {
    state.className = 'state ' + value;
    label.textContent = value === 'connected' ? 'Room connected' : 'Room connection';
    detail.textContent = message || '';
    peerLabel.textContent = [...peers.values()].map(peer => peer.name).join(', ');
    api.postMessage({type:'group.state', status:value, detail:message, peers:[...peers.values()]});
  };
  const send = (type, payload, to) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({type,payload,to}));
  };
  function drop(id) {
    const link = links.get(id);
    if (!link) return;
    links.delete(id);
    link.pc.close();
  }
  function flush(link) {
    const channel = link.channel;
    if (channel?.readyState !== 'open') return;
    while (link.queue.length && channel.bufferedAmount < 256000) {
      const data = link.queue.shift();
      link.bytes -= data.length;
      channel.send(data);
    }
  }
  function bind(link, channel) {
    link.channel = channel;
    channel.bufferedAmountLowThreshold = 128000;
    channel.onopen = channel.onbufferedamountlow = () => flush(link);
    channel.onclose = () => { if (links.get(link.id) === link) drop(link.id); };
    channel.onmessage = event => {
      if (links.get(link.id) !== link || !peers.has(link.id) || typeof event.data !== 'string' || event.data.length > 48000) return;
      try {
        const message = JSON.parse(event.data);
        if (typeof message?.type === 'string' && message.type.startsWith('group.file.')) {
          api.postMessage({type:'group.data',sender:link.id,message});
        }
      } catch { /* Ignore malformed packets. */ }
    };
  }
  function linkFor(id) {
    const existing = links.get(id);
    if (existing) return existing;
    const pc = new RTCPeerConnection({iceServers:config.iceServers || []});
    const link = {id,pc,queue:[],bytes:0,ice:[],operations:Promise.resolve(),offered:false};
    links.set(id,link);
    pc.onicecandidate = event => {
      if (links.get(id) === link && event.candidate) send('signal.ice_candidate',{candidate:event.candidate.toJSON()},id);
    };
    pc.onconnectionstatechange = () => {
      if (links.get(id) === link && ['failed','closed'].includes(pc.connectionState)) drop(id);
    };
    pc.ondatachannel = event => bind(link,event.channel);
    return link;
  }
  function ordered(link, action) {
    link.operations = link.operations.then(async () => {
      if (links.get(link.id) === link) await action();
    }).catch(() => { if (links.get(link.id) === link) drop(link.id); });
  }
  function connectPeer(link) {
    if (link.offered) return;
    link.offered = true;
    if (config.peerId > link.id) {
      send('signal.connect',{},link.id);
      return;
    }
    ordered(link,async () => {
      bind(link,link.pc.createDataChannel('agent-collaboration-files'));
      await link.pc.setLocalDescription(await link.pc.createOffer());
      send('signal.offer',{description:link.pc.localDescription.toJSON()},link.id);
    });
  }
  function onSignal(message) {
    const id = message.from;
    if (!peers.has(id)) return;
    const link = linkFor(id);
    if (message.type === 'signal.connect') {
      if (config.peerId < id) connectPeer(link);
      return;
    }
    ordered(link,async () => {
      const pc = link.pc;
      if (message.type === 'signal.ice_candidate') {
        if (pc.remoteDescription) await pc.addIceCandidate(message.payload.candidate);
        else if (link.ice.length < 64) link.ice.push(message.payload.candidate);
      } else if (message.type === 'signal.offer' || message.type === 'signal.answer') {
        if ((message.type === 'signal.offer') !== (config.peerId > id)) return;
        await pc.setRemoteDescription(message.payload.description);
        for (const ice of link.ice.splice(0)) await pc.addIceCandidate(ice);
        if (message.type === 'signal.offer') {
          link.offered = true;
          await pc.setLocalDescription(await pc.createAnswer());
          send('signal.answer',{description:pc.localDescription.toJSON()},id);
        }
      }
    });
  }
  function open() {
    if (stopped) return;
    const url = new URL('/ws/' + config.roomId, config.server);
    url.search = new URLSearchParams({mode:'group',token:config.token,peer_id:config.peerId});
    socket = new WebSocket(url);
    socket.onmessage = event => {
      let message;
      try { message = JSON.parse(event.data); } catch { return; }
      if (message.type === 'group.joined') {
        joined = true;
        attempts = 0;
        peers.clear();
        for (const peer of message.peers) peers.set(peer.peerId,peer);
        status('connected','Invite collaborators to this workspace.');
      } else if (message.type === 'group.peer') {
        drop(message.peer.peerId);
        peers.set(message.peer.peerId,message.peer);
        status('connected');
      } else if (message.type === 'group.left') {
        peers.delete(message.peerId);
        drop(message.peerId);
        status('connected');
      } else if (message.type === 'group.chat' && peers.has(message.from)) {
        api.postMessage({type:'group.data',sender:message.from,message:message.payload});
      } else if (message.type === 'group.board' || message.type === 'group.locks') {
        api.postMessage({type:message.type,locks:message.locks,waiting:message.waiting});
      } else if (message.type === 'group.changed') {
        api.postMessage({type:'group.changed',revision:message.revision});
      } else if (message.type.startsWith('signal.')) onSignal(message);
    };
    socket.onclose = event => {
      joined = false;
      for (const id of links.keys()) drop(id);
      peers.clear();
      if (stopped) return;
      if (event.code === 4001 || event.code === 4003 || attempts >= 6) {
        status('error',event.reason || 'Could not join this room. Check the invite and coordinator.');
        return;
      }
      status('connecting','Reconnecting to the room…');
      retry = setTimeout(open, Math.min(15000, 500 * 2 ** attempts++));
    };
  }
  window.addEventListener('message',event => {
    if (!joined || event.data?.type !== 'sendData') return;
    const {message, recipient} = event.data;
    if (typeof message?.type !== 'string') return;
    if (message.type.startsWith('chat.')) return send('group.chat',message,recipient);
    if (!peers.has(recipient) || !message.type.startsWith('group.file.')) return;
    const link = linkFor(recipient);
    const data = JSON.stringify(message);
    if (link.bytes + data.length > 12000000) return;
    link.queue.push(data);
    link.bytes += data.length;
    connectPeer(link);
    flush(link);
  });
  window.addEventListener('unload',() => {
    stopped = true;
    clearTimeout(retry);
    socket?.close();
    for (const id of links.keys()) drop(id);
  });
  open();
}
`;

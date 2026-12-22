// 同一首只操作当前播放器。采样仅计算音量峰值，不保存音频。
(() => {
  if (window.top !== window) return;
  let clicked = false, since = 0, current, applied = -1, primed = false;
  let meter, samples, context, source, stream;
  // 加载早期还没有 current。用当前命令的版本号上报，不能提前修改控制跳转的 applied。
  let revisionSeen = -1, watching = false, lastStage = '', clicks = 0;
  let pendingError = null;
  // 网页有一段约 0.1 秒的辅助音频，不代表歌曲已就绪。
  const helper = a => a.duration > 0 && a.duration <= 1;
  const send = data => window.ipc.postMessage(JSON.stringify({ ...data, revision:revisionSeen }));
  function stage(name) {
    if (name === lastStage) return;
    lastStage = name;
    send({stage:name, clicks});
  }
  function fail(name) {
    if (!watching) return;
    watching = false;
    send({error:true, stage:name, clicks});
  }
  // 媒体 error 不冒泡。捕获阶段也能收到网页在点击后动态创建的 audio 的错误。
  document.addEventListener('error', event => {
    const audio = event.target;
    if (!watching || !clicked || audio?.tagName !== 'AUDIO') return;
    if (helper(audio) || (current && audio !== current)) return;
    if (!current && [...document.querySelectorAll('audio')].some(a => a !== audio && !helper(a) && !a.paused && a.readyState >= 2)) return;
    const code = audio.error?.code;
    if (code === 1) return; // 切换音源时正常取消
    // 官方播放器可能在首次媒体错误后切换音源，短暂保留错误，避免提前销毁页面。
    if (code === 4 && !current && audio.currentSrc && !audio.currentSrc.startsWith('blob:')) {
      pendingError ??= {at:Date.now(), audio};
      stage('switching');
      return;
    }
    fail(code === 2 ? 'network' : code === 3 ? 'decode' : code === 4 ? 'unsupported' : 'media');
  }, true);
  function peak(audio) {
    try {
      if (!meter) {
        stream ||= audio.captureStream();
        if (!stream.getAudioTracks().length) return null;
        context ||= new AudioContext();
        source = context.createMediaStreamSource(stream);
        meter = context.createAnalyser();
        meter.fftSize = 8192;
        source.connect(meter);
        samples = new Float32Array(meter.fftSize);
      }
      if (context.state === 'suspended') context.resume().catch(()=>{});
      meter.getFloatTimeDomainData(samples);
      // 用平均响度，不用最高点：成品音乐的最高点几乎一样高，画出来是一整块
      let sum = 0;
      for (const sample of samples) sum += sample*sample;
      return Math.round(100*Math.min(1,Math.sqrt(2*Math.sqrt(sum/samples.length))));
    } catch { return null; }
  }
  let lastBufferCheck=0;
  let scanning = false, scanned = 0, scanDone = false, until = 0, stopTimer = 0;
  function buffered(audio) {
    if (!Number.isFinite(audio.duration) || !audio.duration) return 0;
    let end = 0;
    for (let i=0;i<audio.buffered.length;i++) {
      end+=audio.buffered.end(i)-audio.buffered.start(i);
    }
    return end >= audio.duration-.06 ? 100 : Math.min(99,Math.floor(100*end/audio.duration));
  }
  function stopRegion() {
    if (!current || !until || current.seeking || current.paused) return;
    const left = until-current.currentTime;
    if (left > .012) {
      clearTimeout(stopTimer);
      stopTimer = setTimeout(stopRegion,Math.max(8,Math.min(160,left*1000-8)));
      return;
    }

    until = 0;
    current.pause();
    send({regionEnd:true,position:current.currentTime,length:current.duration});
  }
  function scan(audio) {
    if (!Number.isFinite(audio.duration) || audio.duration<1) return;
    if (!scanning) {
      scanning = true;
      audio.muted=true;
      audio.playbackRate=3.5;
      audio.currentTime=Math.min(scanned,audio.duration-.1);
      audio.play().catch(()=>{if(scanning){scanDone=true;scanning=false;audio.playbackRate=1;}});
      return;
    }
    if (!audio.ended && (audio.seeking || audio.readyState<2)) return;
    // 网页可能在 ended 前自行跳回开头，避免重复扫描。
    const looped=scanned>audio.duration-.9 && audio.currentTime<scanned-.5;
    const pos=looped ? audio.duration : audio.currentTime;
    if (!looped && audio.paused && pos<audio.duration-.35 && !audio.ended) {
      audio.play().catch(()=>{if(scanning){scanDone=true;scanning=false;audio.playbackRate=1;}});
      return;
    }
    const done=looped || audio.ended || pos>=audio.duration-.36;
    send({sample:pos,length:audio.duration,peak:peak(audio),buffer:buffered(audio),complete:done});
    scanned=pos;
    if (done) {
      audio.pause();audio.playbackRate=1;audio.currentTime=0;
      scanning=false;scanDone=true;
    }
  }
  window.__axTick = (revision, at, paused, priming, warm, end, plain, fast) => {
    if (revisionSeen !== revision) {
      revisionSeen = revision;
      lastStage = '';
    }
    watching = !paused || priming;
    const players = [...document.querySelectorAll('audio')].filter(a=>!helper(a));
    // 宿主已在页面启动前静音。缓冲到真实音频后暂停并回到开头。
    if (paused && !priming) {
      clearTimeout(stopTimer);until=0;
      applied=revision;
      if (current && (scanDone || plain || !warm) && Date.now()-lastBufferCheck>1200) {
        lastBufferCheck=Date.now();
        send({buffer:buffered(current)});
      }
      if (!plain && warm && current && !scanDone) {scan(current);return;}
      if (scanning && current) {current.playbackRate=1;scanning=false;}
      if (current && !current.paused) current.pause();
      if (!current && clicked) {
        current = players.find(a=>!a.paused && a.duration>1);
        current?.pause();
      }

      return;
    }
    // 补点前始终先检查实际播放状态。网页切成暂停按钮后仍能接管迟到的音频。
    const audio = current || players.find(a => !a.paused && a.readyState >= 2 && a.duration > 1);
    if (!audio) {
      if (pendingError) {
        if (Date.now() - pendingError.at < 1500) return;
        if (pendingError.audio.error?.code === 4 && !players.some(a=>!a.error && a.networkState===2)) return fail('unsupported');
        pendingError = null;
      }
      const hasData = players.some(a => a.readyState >= 2 || a.buffered?.length > 0);
      const hasSource = players.some(a => a.currentSrc || a.src);
      if (clicked) {
        stage(hasData ? 'start' : hasSource ? 'no_data' : 'source');
        if (clicks >= 2 || Date.now()-since < (hasSource ? 4000 : 3600) ||
            document.querySelector('button[aria-label="Pause"],button[aria-label="暂停"]') ||
            (hasData && players.some(a => !a.paused))) return;
      }
      if (document.readyState === 'loading') return stage('page');
      const buttons = [...document.querySelectorAll('button[aria-label="Play"],button[aria-label="播放"]')];
      const button = buttons.find(b => /^(Play|播放)$/.test(b.textContent.trim())) || buttons[0];
      if (!button || button.disabled) {
        if (!clicked) stage('button');
        return;
      }
      if (!since) since = Date.now();
      if (!clicked && !hasData) {
        // 官网页面先渲染按钮，播放器稍后才会接管。过早点播可能走到尚未可用的音源。
        const nav = globalThis.performance?.getEntriesByType?.('navigation')?.[0];
        // 这台后台已经成功放过一首，网站的播放组件有缓存，不用再等这么久（fast）
        const wired = fast && Object.keys(button).some(k => k.startsWith('__reactProps')); // 按钮已接上网页脚本，点了才有用
        if (!wired && nav?.domInteractive && performance.now() < Math.min(nav.domInteractive + 6500, 9700)) return stage('initializing');
      }
      if (!clicked && Date.now()-since < (hasData ? 80 : 350)) return;
      since = Date.now();
      clicked = true;
      clicks++;
      // 页面上还有「登录」按钮就是没登录，Suno 只让听开头一段
      send({guest:[...document.querySelectorAll('button,a')].some(e => /^(log ?in|sign ?in|登录)$/i.test(e.textContent.trim()))});
      stage('clicked');
      button.click();
      return;
    }
    pendingError = null;
    stage(priming ? 'prime' : audio.seeking ? 'seek' : audio.readyState < 2 ? 'no_data' : 'playing');
    if (!current) {
      current = audio;
      audio.preload="auto";
      audio.addEventListener('ended', () => {if (scanning) scan(audio); else if (until) {until=0;send({regionEnd:true,position:audio.currentTime});} else send({ended:true});});
    }
    if (priming) {
      applied = revision;
      if (!primed) {
        if (audio.readyState < 3 || audio.currentTime <= 0 || audio.seeking) return;
        audio.pause();
        audio.currentTime = 0;
        primed = true;
        return;
      }
      if (!audio.paused) audio.pause();
      if (!audio.seeking && audio.readyState >= 3 && audio.currentTime < 0.1)
        send({primed:true,length:audio.duration,buffer:buffered(audio)});
      return;
    }
    if (applied !== revision) {
      applied = revision;
      clearTimeout(stopTimer);
      until=end || 0;
      if (scanning) {audio.pause();scanning=false;}
      audio.playbackRate=1;
      const target=Math.max(0,Math.min(at,audio.duration-.1));
      // 暂停续播及归零后的重听无需再触发网页 seek。
      if (audio.ended || Math.abs(target-audio.currentTime)>.035) audio.currentTime=target;
      audio.muted=false;
      if (audio.paused) audio.play().catch(()=>{if (revisionSeen === revision && current === audio) fail('rejected');});
      primed = false;
      return;
    }
    if (until) stopRegion();
    if (!audio.paused && !audio.seeking && audio.currentTime > 0)
      send({position:audio.currentTime,length:audio.duration,peak:plain ? null : peak(audio),buffer:buffered(audio)});
  };
})();
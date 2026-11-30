// 门锁。照片、视频和所有的字都加密放在 vault/ 里（每个文件 = 12 字节 IV + AES-256-GCM 密文），
// 钥匙由密码算出来（PBKDF2-SHA256）。密码对了才解得开正文，解开后把钥匙记在这台手机上，下次不用再输。
// 正文解开以后才加载 index.js；它要用哪张照片、哪首歌，就拿路径来问 window.VAULT 要地址。
// 歌不是私人的东西，不加密，放在 tune/ 里：加密的文件得整个取回来才能解，歌那么大，网慢的时候要等很久才出声
(function () {
  const meta = window.VAULT_META;
  const stamp = (/\?v=\d+/.exec((document.currentScript || {}).src || '') || [''])[0];
  const KEEP = 'anniversary:key';
  const $ = (id) => document.getElementById(id);
  const lock = $('lock');
  const input = $('lockInput');
  const go = $('lockGo');
  const note = $('lockNote');
  const subtle = window.crypto && window.crypto.subtle;

  const bytes = (b64) => Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
  const text = (raw) => btoa(String.fromCharCode.apply(null, raw));

  const store = {
    get() {
      try { return localStorage.getItem(KEEP); } catch (err) { return null; }
    },
    set(value) {
      try {
        if (value) localStorage.setItem(KEEP, value);
        else localStorage.removeItem(KEEP);
      } catch (err) {}
    }
  };

  // 密文不用钥匙也能先取。取到的先放着，解开一个扔一个
  const sealed = new Map();
  // 每个密文到了多少（0–1）。视频有好几兆，页面上要告诉人还差多少
  const got = new Map();
  const pull = (name) => {
    if (!sealed.has(name)) {
      const job = fetch(`./vault/${name}.bin`).then((res) => {
        if (!res.ok) throw new Error(`vault ${res.status}`);
        const total = +res.headers.get('content-length');
        // 不知道总长、或者路上被压缩过（长度对不上）的，就不报进度，整个等
        if (!total || res.headers.get('content-encoding') || !res.body || !res.body.getReader) return res.arrayBuffer();
        const reader = res.body.getReader();
        const parts = [];
        let size = 0;
        const step = () => reader.read().then((chunk) => {
          if (chunk.done) {
            const whole = new Uint8Array(size);
            parts.reduce((at, part) => (whole.set(part, at), at + part.length), 0);
            return whole.buffer;
          }
          parts.push(chunk.value);
          size += chunk.value.length;
          got.set(name, Math.min(1, size / total));
          return step();
        });
        return step();
      });
      job.catch(() => sealed.delete(name));
      sealed.set(name, job);
    }
    return sealed.get(name);
  };
  const unseal = (key, name) => pull(name).then((buf) => subtle.decrypt(
    { name: 'AES-GCM', iv: new Uint8Array(buf, 0, 12) }, key, new Uint8Array(buf, 12)
  ));

  const derive = (password) => subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'])
    .then((base) => subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: bytes(meta.salt), iterations: meta.rounds }, base, 256))
    .then((bits) => new Uint8Array(bits));

  // files：原来的路径 → [密文的名字, 类型]，歌是 [名字, 类型, 明文的地址]。解开的东西只活在这一页里，地址别处打不开
  const vault = (key, files) => {
    const urls = new Map();
    Object.keys(files).forEach((path) => {
      if (files[path][2]) urls.set(path, `./${files[path][2]}`);
    });
    const jobs = new Map();
    return {
      // 已经解开的直接给地址，没有就给空串，不等
      peek: (path) => urls.get(path) || '',
      // 这个文件取回来多少了（0–1）；还没开始取就是 0
      progress: (path) => (urls.has(path) ? 1 : (files[path] && got.get(files[path][0])) || 0),
      url(path) {
        if (urls.has(path)) return Promise.resolve(urls.get(path));
        if (jobs.has(path)) return jobs.get(path);
        const file = files[path];
        if (!file) return Promise.reject(new Error(`not in vault: ${path}`));
        const job = unseal(key, file[0]).then((plain) => {
          const url = URL.createObjectURL(new Blob([plain], { type: file[1] }));
          urls.set(path, url);
          jobs.delete(path);
          sealed.delete(file[0]);
          return url;
        }, (err) => {
          jobs.delete(path);
          throw err;
        });
        jobs.set(path, job);
        return job;
      }
    };
  };

  const script = (src) => new Promise((resolve, reject) => {
    const node = document.createElement('script');
    node.src = src;
    node.onload = resolve;
    node.onerror = reject;
    document.body.appendChild(node);
  });

  // 拿钥匙开门。密码不对时正文的校验过不了，抛 WRONG；网络的问题原样抛出去
  const WRONG = new Error('wrong');
  const enter = (raw) => Promise.all([subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']), pull(meta.data)])
    .then(([key]) => unseal(key, meta.data).then((plain) => {
      const book = JSON.parse(new TextDecoder().decode(plain));
      window.ANNIVERSARY = book.data;
      window.VAULT = vault(key, book.files);
      store.set(text(raw));
      return script(`./index.js${stamp}`);
    }, () => { throw WRONG; }));

  const open = () => {
    lock.classList.remove('is-ready', 'is-busy');
    lock.classList.add('is-open');
    setTimeout(() => { lock.hidden = true; }, 1300);
  };

  // 背景里一层慢慢往上飘的金色微尘，门开了就停
  (() => {
    const canvas = $('lockDust');
    const c = canvas.getContext('2d');
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const TINTS = ['255, 217, 160', '246, 182, 168', '255, 244, 224', '217, 180, 122'];
    let w = 0;
    let h = 0;
    let specks = [];
    const size = () => {
      const ratio = Math.min(window.devicePixelRatio || 1, 2);
      w = lock.clientWidth;
      h = lock.clientHeight;
      canvas.width = w * ratio;
      canvas.height = h * ratio;
      c.setTransform(ratio, 0, 0, ratio, 0, 0);
      specks = Array.from({ length: Math.round(w * h / 3600) }, () => ({
        x: Math.random() * w,
        y: Math.random() * h,
        r: 0.4 + Math.random() * 1.1,
        rise: 0.05 + Math.random() * 0.16,
        sway: Math.random() * Math.PI * 2,
        pace: 0.4 + Math.random() * 0.9,
        tint: TINTS[Math.floor(Math.random() * TINTS.length)]
      }));
    };
    let last = 0;
    const frame = (now) => {
      if (lock.hidden) return;
      const step = Math.min(3, (now - last) / 16.67 || 1);
      last = now;
      c.clearRect(0, 0, w, h);
      for (const s of specks) {
        s.y -= s.rise * step;
        s.x += Math.sin(now / 2400 + s.sway) * 0.08 * step;
        if (s.y < -4) {
          s.y = h + 4;
          s.x = Math.random() * w;
        }
        // 一明一暗地闪，越靠下越淡，不抢上面那颗心
        const blink = 0.35 + 0.65 * Math.pow(0.5 + 0.5 * Math.sin(now / 1000 * s.pace + s.sway * 3), 2);
        c.fillStyle = `rgba(${s.tint}, ${(blink * (0.85 - 0.45 * s.y / h)).toFixed(3)})`;
        c.beginPath();
        c.arc(s.x, s.y, s.r, 0, Math.PI * 2);
        c.fill();
      }
      if (!still) requestAnimationFrame(frame);
    };
    size();
    window.addEventListener('resize', size);
    requestAnimationFrame(frame);
  })();

  // 按钮的反馈：手上震一下，耳朵里一声很轻的钟音，按钮上荡开一圈光
  const IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (IOS) {
    // iPhone 没有震动接口，只有系统的「开关」被手指拨动时才给触感：在按钮上盖一层连着隐形开关的 label
    const label = document.createElement('label');
    label.className = 'haptic';
    label.setAttribute('aria-hidden', 'true');
    const toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.setAttribute('switch', '');
    toggle.tabIndex = -1;
    toggle.addEventListener('click', (e) => e.stopPropagation());
    label.appendChild(toggle);
    go.appendChild(label);
  }
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  let ctx = null;
  const bell = (notes) => {
    if (!AudioCtx) return;
    try {
      if (!ctx) ctx = new AudioCtx();
      if (ctx.state === 'suspended') ctx.resume();
      notes.forEach(([freq, delay, gain]) => {
        const at = ctx.currentTime + delay;
        [[1, 1], [2.01, 0.28], [3.02, 0.1]].forEach(([ratio, weight]) => {
          const osc = ctx.createOscillator();
          const amp = ctx.createGain();
          osc.frequency.value = freq * ratio;
          amp.gain.setValueAtTime(0.0001, at);
          amp.gain.exponentialRampToValueAtTime(gain * weight, at + 0.012);
          amp.gain.exponentialRampToValueAtTime(0.0001, at + 1.5 / ratio);
          osc.connect(amp);
          amp.connect(ctx.destination);
          osc.start(at);
          osc.stop(at + 1.6);
        });
      });
    } catch (err) {}
  };
  const pulse = () => {
    go.classList.remove('is-pulse');
    void go.offsetWidth;
    go.classList.add('is-pulse');
  };

  const say = (words) => {
    note.textContent = words;
  };
  const refuse = () => {
    say('不是这个，再想想');
    if (navigator.vibrate) navigator.vibrate([18, 60, 18]);
    bell([[392, 0, 0.1], [330, 0.14, 0.09]]);
    lock.classList.remove('is-wrong');
    void lock.offsetWidth;
    lock.classList.add('is-wrong');
    // 晃完再清空，她直接重输就行，不用一个个删
    setTimeout(() => {
      if (!busy) input.value = '';
    }, 520);
  };

  let busy = false;
  const submit = () => {
    if (busy || !meta || !subtle) return;
    const password = input.value.trim().normalize('NFKC');
    pulse();
    if (navigator.vibrate) navigator.vibrate(22);
    if (!password) {
      bell([[523.25, 0, 0.08]]);
      input.focus();
      return;
    }
    bell([[659.25, 0, 0.1], [987.77, 0.09, 0.07]]);
    busy = true;
    say('');
    lock.classList.add('is-busy');
    go.firstElementChild.textContent = '稍等';
    derive(password).then(enter).then(() => {
      input.blur();
      // 微信里键盘收起后页面有时停在被顶上去的位置
      window.scrollTo(0, 0);
      open();
      if (ctx) setTimeout(() => ctx.close(), 2400);
    }, (err) => {
      busy = false;
      lock.classList.remove('is-busy');
      go.firstElementChild.textContent = '打开';
      if (err === WRONG) refuse();
      else say('网络不太顺，稍等再点一次');
    });
  };

  go.addEventListener('click', (e) => {
    // 开关被补点的那一下不是用户的点按
    if (e.target.matches('.haptic input')) return;
    submit();
  });
  lock.addEventListener('submit', (e) => {
    e.preventDefault();
    submit();
  });
  input.addEventListener('input', () => {
    say('');
    lock.classList.remove('is-wrong');
  });

  if (!meta || !subtle) {
    lock.classList.add('is-ready', 'is-dead');
    say('这个浏览器打不开这一页，换微信或 Safari 试试');
    return;
  }

  // 门还没开就把正文的密文拉回来，开门以后少等一会儿
  pull(meta.data).catch(() => {});
  // 背景音乐也不等开门：播放器现在就建好开始取歌，开门后 index.js 接着用它。出声仍然要等她碰一下屏幕
  if (meta.bgm) {
    try {
      const tune = new Audio();
      tune.loop = true;
      tune.preload = 'auto';
      tune.src = `./${meta.bgm}`;
      tune.load();
      window.BGM = tune;
    } catch (err) {}
  }

  // 这台手机开过门：直接用记下的钥匙。钥匙对不上（换过密码）就丢掉，重新问
  const kept = store.get();
  const ask = () => lock.classList.add('is-ready');
  if (!kept) {
    ask();
    return;
  }
  let raw = null;
  try { raw = bytes(kept); } catch (err) {}
  if (!raw || raw.length !== 32) {
    store.set(null);
    ask();
    return;
  }
  const again = () => enter(raw).then(open, (err) => {
    if (err === WRONG) {
      store.set(null);
      ask();
      return;
    }
    // 网络没通：钥匙留着，过一会儿自己再试
    say('网络不太顺，正在重试…');
    setTimeout(() => {
      say('');
      again();
    }, 3000);
  });
  again();
})();

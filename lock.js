// 门锁。照片、视频和所有的字都加密放在 vault/ 里（每个文件 = 12 字节 IV + AES-256-GCM 密文），
// 钥匙由密码算出来（PBKDF2-SHA256）。密码对了才解得开正文，解开后把钥匙记在这台手机上，一天之内不用再输。
// 正文解开以后才加载 index.js；它要用哪张照片、哪首歌，就拿路径来问 window.VAULT 要地址。
// 歌不是私人的东西，不加密，放在 tune/ 里：加密的文件得整个取回来才能解，歌那么大，网慢的时候要等很久才出声
(function () {
  const meta = window.VAULT_META;
  const stamp = (/\?v=\d+/.exec((document.currentScript || {}).src || '') || [''])[0];
  const KEEP = 'anniversary:key';
  // 输对一次密码管多久。从输对的那一刻算起，中间再打开不会顺延
  const LAST = 24 * 3600 * 1000;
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
  // 取回来过的。解开以后 sealed 里就没有它了，后台预取靠这个知道不用再取一遍
  const had = new Set();
  // 正在取的可以半路叫停：后台预取给她眼前要看的东西让路时用
  const stops = new Map();
  const pull = (name) => {
    if (!sealed.has(name)) {
      const stop = window.AbortController ? new AbortController() : null;
      if (stop) stops.set(name, stop);
      const job = fetch(`./vault/${name}.bin`, stop ? { signal: stop.signal } : undefined).then((res) => {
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
      job.then(() => {
        stops.delete(name);
        had.add(name);
      }, () => {
        // 叫停以后可能马上又重新取了，那时这里登记的已经是新的一趟，别动它
        if (sealed.get(name) !== job) return;
        sealed.delete(name);
        stops.delete(name);
        got.delete(name);
      });
      sealed.set(name, job);
    }
    return sealed.get(name);
  };

  // 后台预取。vault.js 里按「她会先看到哪个」排好了所有密文的名字和大小，密码页一打开就一个个往回取：
  // 照片这样小的三个一起，视频这样大的一次只取一个。等她点开的时候，东西多半已经在手机里了。
  // 页面来要地址的是她眼前就要看的，永远优先：这时后台不开新的，刚取了个头的大文件先停下把网速让出来，回头重取
  const BIG = 1 << 20;
  const line = ((meta && meta.warm) || []).map(([name, size]) => ({ name, size, tries: 0 }));
  const flying = new Map();
  // 页面正等着的：密文的名字 → 有几处在等
  const front = new Map();
  // 开门以前只能把密文取回来放着；开门以后换成「取回来顺手解开」
  let fetchOne = (name) => pull(name);
  // 开门以后，叫停一个文件时还要把它「正在解」的登记撤掉
  let halted = () => {};
  const feed = () => {
    while (!front.size && line.length) {
      const item = line[0];
      if (had.has(item.name) || sealed.has(item.name)) {
        line.shift();
        continue;
      }
      const heavy = item.size >= BIG || Array.from(flying.values()).some((other) => other.size >= BIG);
      if (flying.size >= (heavy ? 1 : 3)) return;
      line.shift();
      flying.set(item.name, item);
      const trip = item.trip = {};
      fetchOne(item.name).then(() => true, () => false).then((ok) => {
        // 这一趟被叫停了：它已经排回队伍最前面，说不定都重新出发了
        if (item.trip !== trip) return;
        flying.delete(item.name);
        // 网络闪了一下：过几秒排到队尾再试，试三回还不行就留给她点开的时候再取
        if (!ok && ++item.tries < 3) {
          setTimeout(() => {
            line.push(item);
            feed();
          }, 4000);
        }
        feed();
      });
    }
  };
  const hold = (name) => {
    front.set(name, (front.get(name) || 0) + 1);
    flying.forEach((item, other) => {
      // 小的、快取完的、页面自己也在等的，都让它取完
      if (item.size < BIG || front.has(other) || (got.get(other) || 0) > 0.7 || !stops.has(other)) return;
      item.trip = null;
      flying.delete(other);
      line.unshift(item);
      sealed.delete(other);
      got.delete(other);
      halted(other);
      stops.get(other).abort();
      stops.delete(other);
    });
  };
  const release = (name) => {
    const left = (front.get(name) || 1) - 1;
    if (left) front.set(name, left);
    else front.delete(name);
    feed();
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
    // 密文的名字 → 原来的路径。两处用了同一张照片的，密文只有一份，解开一次两处都能用
    const paths = {};
    const twins = {};
    Object.keys(files).forEach((path) => {
      const name = files[path][0];
      if (files[path][2]) urls.set(path, `./${files[path][2]}`);
      else if (paths[name]) (twins[name] = twins[name] || []).push(path);
      else paths[name] = path;
    });
    const jobs = new Map();
    // 取回来、解开、换成一个地址。同一个文件同时只做一趟
    const fill = (asked) => {
      if (urls.has(asked)) return Promise.resolve(urls.get(asked));
      const file = files[asked];
      if (!file) return Promise.reject(new Error(`not in vault: ${asked}`));
      const path = paths[file[0]];
      if (jobs.has(path)) return jobs.get(path);
      const job = unseal(key, file[0]).then((plain) => {
        const url = URL.createObjectURL(new Blob([plain], { type: file[1] }));
        [path].concat(twins[file[0]] || []).forEach((each) => urls.set(each, url));
        jobs.delete(path);
        sealed.delete(file[0]);
        return url;
      }, (err) => {
        if (jobs.get(path) === job) jobs.delete(path);
        throw err;
      });
      jobs.set(path, job);
      return job;
    };
    const settle = (name) => {
      if (paths[name]) fill(paths[name]).catch(() => {});
    };
    halted = (name) => jobs.delete(paths[name]);
    fetchOne = (name) => (paths[name] ? fill(paths[name]) : Promise.resolve());
    // 开门前已经取回来放着的、正取到一半的，都接着解开
    had.forEach(settle);
    flying.forEach((item, name) => settle(name));
    return {
      // 已经解开的直接给地址，没有就给空串，不等
      peek: (path) => urls.get(path) || '',
      // 这个文件取回来多少了（0–1）；还没开始取就是 0
      progress: (path) => (urls.has(path) ? 1 : (files[path] && got.get(files[path][0])) || 0),
      // 页面来要地址：后台给它让路，等它到了再接着取别的
      url(path) {
        if (urls.has(path)) return Promise.resolve(urls.get(path));
        const file = files[path];
        if (!file) return Promise.reject(new Error(`not in vault: ${path}`));
        hold(file[0]);
        const job = fill(path);
        const done = () => release(file[0]);
        job.then(done, done);
        return job;
      },
      // 这些是接下来最可能被点开的（翻到了这一年、进了这一年的相册）：排到后台队伍的最前面
      warm(list) {
        const names = list.map((path) => files[path] && files[path][0]);
        const picked = line.filter((item) => names.includes(item.name))
          .sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name));
        picked.forEach((item) => line.splice(line.indexOf(item), 1));
        line.unshift(...picked);
        feed();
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
  // fresh：这把钥匙是刚输密码算出来的。只有这时才记下来（连同时刻）；拿记着的钥匙进来的不重记，期限才不会越用越长
  const enter = (raw, fresh) => Promise.all([subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']), pull(meta.data)])
    .then(([key]) => unseal(key, meta.data).then((plain) => {
      const book = JSON.parse(new TextDecoder().decode(plain));
      window.ANNIVERSARY = book.data;
      window.VAULT = vault(key, book.files);
      if (fresh) store.set(`${Date.now()}:${text(raw)}`);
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
      // 这个播放器是在她的点按里建的，手机认它；开门以后交给 index.js 接着用，开场的粒子换形才出得了声
      if (!ctx) ctx = window.SFX = new AudioCtx();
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
    derive(password).then((raw) => enter(raw, true)).then(() => {
      input.blur();
      // 微信里键盘收起后页面有时停在被顶上去的位置
      window.scrollTo(0, 0);
      open();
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
  // 照片和视频的密文也现在就开始往回取，她输密码的这一会儿不白等
  feed();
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

  // 这台手机一天之内开过门：直接用记下的钥匙。过期了、钥匙对不上（换过密码）就丢掉，重新问
  const kept = store.get();
  const ask = () => lock.classList.add('is-ready');
  if (!kept) {
    ask();
    return;
  }
  // 记的是「时刻:钥匙」。没带时刻的是以前记的，也算过期；时刻比现在还晚（手机的钟被往回拨过）同样不认
  const [at, key] = kept.split(':');
  const age = Date.now() - at;
  let raw = null;
  try { raw = key && age >= 0 && age < LAST ? bytes(key) : null; } catch (err) {}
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

// Use the visitor's calendar, including when a sleeping phone wakes in a new season.
const holidays = {
  easter: {
    title: 'Happy Easter,', color: '#dbf3e7',
    line: 'A little springtime, just for you.',
    art: 'Mom shows her daughter a hand-painted egg beside a spring basket and bunny.',
    letter: ['I still think of you whenever I see a bowl of brightly colored eggs.', 'Thanks for always saving the prettiest one for me.'],
  },
  july: {
    title: 'Happy Fourth,', color: '#102658',
    line: 'Save me a seat for the fireworks.',
    art: 'Mom and her son share Fourth of July fireworks over a lake by video.',
    letter: ['Remember how we used to count the seconds between the flash and the boom?', 'I still look over for your reaction to the grand finale.'],
  },
  halloween: {
    title: 'Happy Halloween,', color: '#2c0b31',
    line: 'You always made it magical.',
    art: 'Mom in a witch hat laughs with her daughter in cat ears next to a glowing pumpkin.',
    letter: ['You turned old sheets, buttons and a little imagination into the best costumes on the block.', 'This year, I just want to see your smile.'],
  },
  thanksgiving: {
    title: 'Happy Thanksgiving,', color: '#ffe8c2',
    line: 'I’m thankful for you.',
    art: 'Mom shows her son a warm pumpkin pie on a Thanksgiving video call.',
    letter: ['I know your recipes by heart, but I still call to ask how long the pie needs.', 'Sometimes I just want to hear your voice.'],
  },
  christmas: {
    title: 'Merry Christmas,', color: '#03292a',
    line: 'The best gift is time together.',
    art: 'In a Christmas snow globe, Mom waves to her son and daughter on a video call.',
    letter: ['When I was little, I thought Christmas magic came from the North Pole. Now I know it was you.', 'I wish I could give you a hug. For now, I’ll settle for that smile.'],
  },
  newyear: {
    title: 'Happy New Year,', color: '#111535',
    line: 'Here’s to more time together.',
    art: 'Mom and her daughter raise their glasses on a video call under New Year’s fireworks.',
    letter: ['You were my first call when something went right, and my first call when it all went wrong.', 'Here’s to calling you this year just because.'],
  },
  valentine: {
    title: 'Happy Valentine’s Day,', color: '#ffe0dc',
    line: 'You were my first Valentine.',
    art: 'Mom holds a red paper heart up to her son on a Valentine’s Day call.',
    letter: ['Remember those little paper hearts I used to make for you?', 'If I could fit everything I love about you on one, it would cover the whole fridge.'],
  },
  mothers: {
    title: 'Happy Mother’s Day,', color: '#fff0cd',
    line: 'Today, I want to hear your stories.',
    art: 'Surrounded by spring peonies, Mom laughs with her daughter on a video call.',
    letter: ['You listened to every little story I came home with, even the ones that took forever to tell.', 'Today it’s my turn to listen. Tell me everything.'],
  },
};

// Gregorian Easter Sunday, using the Meeus/Jones/Butcher calendar algorithm.
function easterSunday(year) {
  const a = year % 19, b = Math.floor(year/100), c = year % 100;
  const f = Math.floor((b+8)/25), g = Math.floor((b-f+1)/3);
  const h = (19*a+b-Math.floor(b/4)-g+15)%30;
  const l = (32+2*(b%4)+2*Math.floor(c/4)-h-c%4)%7;
  const m = Math.floor((a+11*h+22*l)/451);
  const days = h+l-7*m+114;
  return new Date(year, Math.floor(days/31)-1, days%31+1);
}

function seasonFor(date) {
  const month = date.getMonth() + 1, day = date.getDate();
  if (month === 12 && day <= 26) return 'christmas';
  if (month === 12 || month === 1) return 'newyear';
  if (month === 2 && day <= 14) return 'valentine';
  const year = date.getFullYear();
  const today = new Date(year,month-1,day);
  const easter = easterSunday(year);
  if (today >= new Date(year,easter.getMonth(),easter.getDate()-6) && today <= easter) return 'easter';
  if (month === 7 && day <= 4) return 'july';
  if (month === 10 && day >= 18) return 'halloween';
  const fourthThursday = 22 + (11 - new Date(year,10,1).getDay())%7;
  if (month === 11 && day >= fourthThursday-6 && day <= fourthThursday) return 'thanksgiving';
  const secondSunday = 8 + (7 - new Date(date.getFullYear(), 4, 1).getDay()) % 7;
  if (month === 5 && day <= secondSunday) return 'mothers';
  return 'classic';
}

const $ = selector => document.querySelector(selector);
const preview = new URLSearchParams(location.search).get('theme');
const root = document.documentElement;
const art = $('#season-art');
const fields = [$('.lede'), $('.intro'), ...document.querySelectorAll('#note p')];
const original = fields.map(el => el.textContent);
const color = $('meta[name="theme-color"]');
const originalColor = color.content;
let timer, failed;
function updateSeason() {
  const now = new Date();
  clearTimeout(timer);
  timer = setTimeout(updateSeason, new Date(now.getFullYear(), now.getMonth(), now.getDate()+1) - now + 100);
  let key = preview === 'classic' || Object.hasOwn(holidays, preview) ? preview : seasonFor(now);
  if (key === failed) key = 'classic';
  if (root.dataset.theme === key) return;
  shaken = -10;
  if (ctx) ctx.clearRect(0,0,canvas.width,canvas.height);
  root.dataset.theme = key;
  const holiday = holidays[key];
  $('.hero').setAttribute('aria-labelledby', holiday ? 'season-title' : 'hero-title');
  color.content = holiday?.color || originalColor;
  root.style.setProperty('--scene-art', holiday ? 'url("/assets/seasons/' + key + '-small.webp")' : 'none');
  root.style.setProperty('--greeting', holiday ? '"' + holiday.title + ' Mom!"' : '"Hey, Mom!"');
  const copy = holiday ? [holiday.line, 'Free video calls. No sign-up or download.', ...holiday.letter] : original;
  fields.forEach((el,i) => { el.textContent = copy[i]; });
  if (holiday) {
    $('.greeting em').textContent = holiday.title;
    art.alt = holiday.art;
    art.onerror = () => { failed = key; updateSeason(); };
    art.sizes = '(max-width: 760px) 130vw, 100vw';
    art.srcset = '/assets/seasons/' + key + '-small.webp 1080w, /assets/seasons/' + key + '.webp 1774w';
    art.src = '/assets/seasons/' + key + '.webp';
  } else {
    art.onerror = null;
    art.removeAttribute('srcset');
    art.removeAttribute('src');
  }
  showMotion();
}
window.addEventListener('pageshow', updateSeason);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) updateSeason();
  showMotion();
});

// A single transparent layer. No frame work while reading help or on a call.
const canvas = $('#atmosphere');
const ctx = canvas.getContext('2d');
const toggle = $('.motion');
const globe = $('#shake-globe');
let shaken = -10;
globe.addEventListener('click', () => { shaken = elapsed; });
const reduce = matchMedia('(prefers-reduced-motion: reduce)');
let paused = false, inView = true, frame, last = 0, elapsed = 0;
const flakes = Array.from({ length: 145 }, () => ({
  x: Math.random(), y: Math.random(), r: Math.random(), phase: Math.random()*6.28,
}));
function showMotion() {
  cancelAnimationFrame(frame);
  const enabled = ctx && holidays[root.dataset.theme] && !reduce.matches;
  toggle.hidden = !enabled;
  globe.hidden = !enabled || paused || root.dataset.theme !== 'christmas';
  canvas.hidden = !enabled;
  if (enabled && !paused && inView && !document.hidden && document.body.dataset.view === 'landing') {
    last = 0;
    frame = requestAnimationFrame(draw);
  }
}
toggle.addEventListener('click', () => {
  paused = !paused;
  toggle.classList.toggle('paused',paused);
  toggle.setAttribute('aria-label',paused ? 'Play animation' : 'Pause animation');
  showMotion();
});
reduce.addEventListener('change',showMotion);
new MutationObserver(showMotion).observe(document.body,{attributes:true,attributeFilter:['data-view']});
new IntersectionObserver(([entry]) => { inView = entry.isIntersecting; showMotion(); }).observe(canvas);
function draw(now) {
  frame = requestAnimationFrame(draw);
  if (now - last < 32) return;
  elapsed += last ? Math.min(now-last,80)/1000 : 0;
  last = now;
  const w = canvas.clientWidth, h = canvas.clientHeight, t = elapsed;
  if (!w || !h) return;
  const scale = Math.min(devicePixelRatio, 1.5);
  if (canvas.width !== Math.round(w*scale) || canvas.height !== Math.round(h*scale)) {
    canvas.width = Math.round(w*scale);
    canvas.height = Math.round(h*scale);
    ctx.setTransform(scale,0,0,scale,0,0);
  }
  ctx.clearRect(0,0,w,h);
  const key = root.dataset.theme, snow = key === 'christmas', confetti = key === 'newyear' || key === 'july';
  if (snow && t - shaken < 3.4) flurry(w,h,t - shaken);
  if (confetti) fireworks(w,h,t);
  const count = Math.min(flakes.length, Math.round((w+250) * (snow ? .09 : .036)));
  for (let i=0; i<count; i++) {
    const {x,y,r,phase} = flakes[i];
    const px = x*w + 14*Math.sin(t*.6+phase);
    const py = (y*(h+32) + t*(11+25*r))%(h+32)-16;
    const size = snow ? .5 + r*r*2.4 : 2 + r*4;
    ctx.save();
    ctx.translate(px,py);
    ctx.rotate(phase+t*.7);
    ctx.globalAlpha = (w>760 && px<w*.42 ? .27 : .65) * (.7+.3*Math.sin(t*1.7+phase));
    ctx.fillStyle = snow ? '#fff9e7' : confetti ? ['#ffdc82','#c3cbff','#fff2c4'][i%3] :
      key === 'valentine' ? '#df3761' : key === 'thanksgiving' || key === 'halloween' ? ['#ffaf36','#ce5029','#ef7424'][i%3] : ['#f8899d','#fff8ed','#efad49'][i%3];
    ctx.beginPath();
    if (snow) ctx.arc(0,0,size,0,Math.PI*2);
    else {
      ctx.scale(size, size*Math.cos(phase+t));
      if (confetti) ctx.rect(-.44,-1,.88,2);
      else if (key==='valentine') {
        ctx.moveTo(0,1); ctx.bezierCurveTo(-2,-.4,-.7,-1.5,0,-.6);
        ctx.bezierCurveTo(.7,-1.5,2,-.4,0,1);
      } else ctx.ellipse(0,0,.65,1.3,0,0,Math.PI*2);
    }
    ctx.fill(); ctx.restore();
  }
  // Tiny glints come and go at different times, without flashing the whole scene.
  if (snow || confetti) for (let i=0;i<24;i++) {
    const {x,y,phase} = flakes[i];
    const glow = Math.max(0, Math.sin(phase + t*(.8+x))) ** 5;
    if (glow < .05 || (y>.26 && y<.7 && x>.48)) continue;
    ctx.save();
    ctx.translate(x*w,y*h);
    ctx.globalAlpha = glow;
    ctx.fillStyle = '#ffe4a5';
    ctx.shadowColor = '#ffbd50'; ctx.shadowBlur = 9;
    ctx.scale(4*glow,7*glow);
    ctx.beginPath(); ctx.moveTo(0,-1);
    for(let j=0;j<4;j++) {ctx.quadraticCurveTo(0,0,1,0);ctx.rotate(Math.PI/2);}
    ctx.fill();ctx.restore();
  }
}
updateSeason();

// A swirl begins at the base, lifts and settles back under gravity.
function flurry(w,h,t) {
  const width = Math.max(w,h*2);
  const alignment = w <= 760 ? 1 : w <= 1000 ? .69 : .65;
  const radius = width * .208;
  const cx = width * .705 - (width-w)*alignment;
  const cy = h * .41;
  ctx.save();
  ctx.translate(cx,cy);
  ctx.beginPath();
  ctx.arc(0,0,radius,0,Math.PI*2);
  ctx.clip();
  for (const {x,y,r,phase} of flakes) {
    const age = t - y*.42;
    if (age<0) continue;
    const height = .76 - (1.1 + r*1.12)*age + .81*age*age;
    const drift = (x-.5)*1.35 + .22*Math.sin(age*3+phase);
    if (height>.8) continue;
    ctx.globalAlpha = Math.min(.9,age*5,(.8-height)*3);
    ctx.fillStyle = x>.8 ? '#ffdb80' : '#fff';
    ctx.beginPath();
    ctx.arc(radius*drift, radius*height, 1+y*2, 0, Math.PI*2);
    ctx.fill();
  }
  ctx.restore();
}

function fireworks(w,h,t) {
  const age = (t % 2.6)/1.9;
  if (age>1) return;
  const index = Math.floor(t/2.6)%3;
  const right = [.178,.098,.265][index];
  ctx.save();
  const photoHeight = w>760 && w<=1000 ? w/2 : h;
  ctx.translate(w - right*(w<=760 ? Math.max(w,h*2) : w),
    (h-photoHeight)/2 + [.11,.17,.125][index]*photoHeight);
  ctx.strokeStyle = ['#ffdc91','#d3ceff','#ffb986'][index];
  ctx.lineWidth = 1.4;
  for (let i=0;i<48;i++) {
    const angle = i*Math.PI/24;
    const speed = photoHeight*(.07+flakes[i].r*.08);
    const at = a => [Math.cos(angle)*speed*(1-(1-a)**3),Math.sin(angle)*speed*(1-(1-a)**3)+h*.1*a*a];
    ctx.globalAlpha = (1-age)*.9;
    ctx.beginPath();
    ctx.moveTo(...at(Math.max(0,age-.08)));
    ctx.lineTo(...at(age));
    ctx.stroke();
  }
  ctx.restore();
}

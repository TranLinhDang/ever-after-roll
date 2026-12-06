const $ = id => document.getElementById(id);
const dialog = $('dialog');
const workspace = $('workspace');
const invite = new URLSearchParams(location.hash.slice(1)).get('invite');
const iconPaths = {
  camera: '<path d="M3 7h4l2-3h6l2 3h4v13H3z"/><circle cx="12" cy="13" r="3.5"/>',
  film: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4m10 0h4M3 15h4m10 0h4"/>',
  book: '<path d="M12 6C9 4 5 4 3 5v14c3-1 6-1 9 1 3-2 6-2 9-1V5c-2-1-6-1-9 1v14z"/>',
  qr: '<path d="M3 3h6v6H3zm12 0h6v6h-6zM3 15h6v6H3zm12 0h3v3h3v3m0-6v1m-6 5h1"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 1 1 8 0v3m-4 4v3"/>'
};
const icon = name => '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' + iconPaths[name] + '</svg>';
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[char]);
const button = (text, action, css = 'ghost', glyph = '', extra = '') =>
  '<button class="' + css + '" type="button" data-action="' + action + '" ' + extra + '>' +
  (glyph ? icon(glyph) : '') + text + '</button>';
const formatDate = date => new Intl.DateTimeFormat('en-AU', {dateStyle: 'long', timeZone: 'UTC'})
  .format(new Date(date + 'T12:00:00Z'));
const formatTime = time => new Intl.DateTimeFormat('en-AU', {dateStyle: 'medium', timeStyle: 'short'})
  .format(new Date(time));
const media = id => '/media/' + id;
const empty = (text, glyph) => '<div class="empty">' + icon(glyph) + '<p>' + text + '</p></div>';
const heading = (title, copy, glyph) => '<div class="card-head"><div><h2>' + title +
  '</h2><p class="muted">' + copy + '</p></div><span class="section-icon">' + icon(glyph) + '</span></div>';
let state;
let section = 'overview';
let lightboxId;
let toastTimer;
let previewUrl;
let currentRecap;
let uploadBatch;

async function request(path, body) {
  const options = body === undefined ? {} : {method: 'POST', body: body instanceof FormData ? body : JSON.stringify(body)};
  const response = await fetch('/api/' + path, options);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || 'The wedding site is temporarily unavailable.');
  return result;
}

async function refresh() {
  const next = await request('wedding' + (invite ? '?invite=' + encodeURIComponent(invite) : ''));
  if (JSON.stringify(state) !== JSON.stringify(next)) {
    state = next;
    render();
  }
}

function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 4000);
}

function show(title, body) {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
  uploadBatch = null;
  dialog.innerHTML = '<div class="dialog-head"><h2 id="dialog-title">' + title +
    '</h2>' + button('×', 'close', 'close', '', 'aria-label="Close"') + '</div><div class="dialog-body">' + body + '</div>';
  if (!dialog.open) dialog.showModal();
}

function form(content, label, id) {
  return '<form data-form="' + id + '">' + content +
    '<p class="error" role="alert" hidden></p><div class="actions"><button class="primary" type="submit">' +
    label + '</button></div></form>';
}

function album(full) {
  let content;
  if (state.role && (state.revealed || state.role === 'host') && state.photos.length) {
    const entries = full ? state.photos : state.photos.slice(0, 6);
    content = '<div class="grid">' + entries.map(photo => '<figure class="photo">' +
      button('<img src="' + media(photo.id) + '" alt="Open photo by ' + escape(photo.name) + '" loading="lazy">', 'photo', '', '', 'data-id="' + photo.id + '"') +
      '<figcaption>' + escape(photo.name) + '</figcaption></figure>').join('') + '</div>';
  } else if (state.role && !state.revealed && state.role === 'guest') {
    content = empty('The album opens ' + formatTime(state.config.reveal) + '.', 'lock');
  } else {
    content = empty(state.role ? 'The roll is ready for its first photo.' : 'Photos from the people who were there, all in one album.', 'film');
  }
  const photoCount = state.photos?.length || 0;
  const recap = full && state.role && state.revealed && !state.open && photoCount > 0;
  const copy = state.role === 'guest' && state.config.visibility === 'own' ? 'Photos from your camera.' :
    'See the day from every angle.';
  return '<section class="card ' + (full ? 'full' : '') + '" id="album">' + heading('The album', copy, 'film') + content +
    (recap ? '<div class="actions">' + button('Watch the recap', 'recap', 'primary', 'film') + '</div>' : '') +
    (!full && photoCount ? '<div class="actions">' + button('View all photos', 'album') + '</div>' : '') + '</section>';
}

function guestBook(full) {
  const entries = state.notes || [];
  const notes = (full ? entries : entries.slice(0, 2)).map(note => '<article class="note"><strong>' + escape(note.name) +
    '</strong><time datetime="' + note.time + '">' + formatTime(note.time) + (note.hidden ? ' · Hidden' : '') + '</time>' +
    '<p>' + escape(note.message) + '</p>' +
    (note.hasPhoto ? '<img src="' + media(note.id) + '" alt="Photo from ' + escape(note.name) + '" loading="lazy">' : '') +
    (state.role === 'host' ? '<div class="actions">' +
      button(note.hidden ? 'Show' : 'Hide', note.hidden ? 'show' : 'hide', 'ghost', '', 'data-id="' + note.id + '"') +
      button('Delete', 'delete', 'ghost', '', 'data-id="' + note.id + '"') + '</div>' : '') + '</article>').join('');
  return '<section class="card ' + (full ? 'full' : '') + '" id="book">' +
    heading('Guest book', 'Leave a little love for the couple.', 'book') +
    (notes || empty(state.role ? 'Be the first to leave a note.' : 'Guests can leave a message and a photo.', 'book')) +
    '<div class="actions">' + (state.role === 'guest' ? button('Write a note', 'note', 'primary') : '') +
    (!full && entries.length ? button('Read all notes', 'book') : '') + '</div></section>';
}

function shotLabel() {
  if (!state.open) return 'The wedding roll is closed.';
  return state.remaining === 1 ? 'You have one shot left.' : 'You have ' + state.remaining + ' shots left.';
}

function render() {
  if (state.config) {
    $('wedding-title').textContent = state.config.title;
    $('wedding-details').textContent = formatDate(state.config.date) + (state.config.venue ? ' · ' + state.config.venue : '');
    document.title = state.config.title + ' | Ever After Roll';
  } else {
    $('wedding-title').innerHTML = 'A day to<br><em>remember.</em>';
    $('wedding-details').textContent = 'THE WEDDING ROLL';
    document.title = 'Ever After Roll';
  }

  $('navigation').innerHTML = state.role ? [
    ['overview', 'Wedding'], ['album', 'Album'], ['book', 'Guest book']
  ].map(([key, label]) => button(label, key, '', '', 'aria-current="' + (section === key) + '"')).join('') : '';
  $('account').innerHTML = state.role === 'host' ? button('Host settings', 'settings') :
    state.exists && !state.role ? button('Host access', 'login') : '';

  let intro = 'A shared camera for your wedding day.';
  let actions = '';
  if (state.role === 'host') {
    intro = 'Share the invitation so guests can add their photos and notes.';
    actions = button('Invite guests', 'invite', 'light', 'qr');
  } else if (state.role === 'guest') {
    intro = 'Welcome, ' + state.name + '. ' + shotLabel();
    if (state.open && state.remaining) actions = button('Take a photo', 'capture', 'light', 'camera') +
      button('Upload photos', 'upload', 'ghost');
  } else if (state.canJoin) {
    intro = 'Add your photos to the wedding roll and leave the couple a note.';
    actions = button('Join the wedding', 'join', 'light', 'camera');
  } else if (state.setup) {
    actions = button('Set up your wedding', 'setup', 'light', 'camera');
  } else {
    intro = state.exists ? 'Use your invitation link or scan the wedding QR code to join.' :
      'The host is getting the wedding roll ready.';
  }
  $('wedding-intro').textContent = intro;
  $('hero-actions').innerHTML = actions;
  if (section === 'album' && state.role) workspace.innerHTML = album(true);
  else if (section === 'book' && state.role) workspace.innerHTML = guestBook(true);
  else workspace.innerHTML = album(false) + guestBook(false);
}

function localValue(value) {
  if (!value) return '';
  const date = new Date(value);
  return new Date(+date - 60_000 * date.getTimezoneOffset()).toISOString().slice(0, 16);
}

function settings(edit) {
  const value = state.config || {};
  const setupCode = !edit && state.setupCode ?
    '<label>Host setup code<input type="password" name="setupCode" required maxlength="256" autocomplete="off"></label>' : '';
  show(edit ? 'Host settings' : 'Set up your wedding', form(setupCode +
    '<label>Names or wedding title<input name="title" required maxlength="75" placeholder="Alex & Sam" value="' + escape(value.title) + '"></label>' +
    '<label>Venue <span class="helper">Optional</span><input name="venue" maxlength="85" placeholder="Venue or city" value="' + escape(value.venue) + '"></label>' +
    '<div class="two"><label>Wedding date<input type="date" name="date" required value="' + (value.date || '') + '"></label>' +
    '<label>Shots per guest<input type="number" name="shots" required min="1" max="100" value="' + (value.shots || 12) + '"></label></div>' +
    '<div class="two"><label>Close photo submissions<input type="datetime-local" name="ends" value="' + localValue(value.ends) + '"></label>' +
    '<label>Reveal guest photos<input type="datetime-local" name="reveal" value="' + localValue(value.reveal) + '"></label></div>' +
    '<p class="helper">Times use this device’s time zone. Leave closing blank to keep the roll open, or reveal blank for immediate access.</p>' +
    '<label>Guest album access<select name="visibility"><option value="shared">All revealed photos</option>' +
    '<option value="own"' + (value.visibility === 'own' ? ' selected' : '') + '>Only their own revealed photos</option></select></label>',
    edit ? 'Save settings' : 'Create wedding', edit ? 'settings' : 'setup') +
    (edit ? '<div class="actions"><span class="muted">' + state.guests + ' guests joined</span>' + button('Lock host access', 'logout') + '</div>' : ''));
}

function invites() {
  const url = location.origin + '/#invite=' + state.invite;
  show('Invite your guests', '<div class="clipboard"><div id="qr"></div>' +
    '<p>Scan to join ' + escape(state.config.title) + '.</p>' +
    '<label>Guest invitation link<input id="copy-value" readonly value="' + escape(url) + '"></label>' +
    '<div class="actions">' + button('Copy link', 'copy', 'primary') + button('Print QR code', 'print') +
    '<a class="button ghost" id="qr-download" download="wedding-qr.gif">Save QR code</a></div></div>' +
    '<div class="actions">' + button('Replace invitation link', 'rotate') + '</div>');
  const qr = qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  const src = qr.createDataURL(6, 24);
  const img = document.createElement('img');
  img.alt = 'QR code for the guest invitation';
  img.src = src;
  $('qr').append(img);
  $('qr-download').href = src;
}

function photoForm(capture, note = false) {
  const batch = !capture && !note;
  const input = '<label>' + (note ? 'Photo (optional)' : batch ? 'Select photos' : 'Photo') +
    '<input id="image-input" type="file" name="file" accept="image/*"' +
    (capture ? ' capture="environment"' : '') + (batch ? ' multiple' : '') + (note ? '' : ' required') + '></label>';
  show(note ? 'Write a note' : capture ? 'Take a photo' : 'Upload photos', form(
    (note ? '<label>Your message<textarea name="message" placeholder="A favourite memory, or a wish for the couple…" required maxlength="700"></textarea></label>' : '') +
    input + '<img id="upload-preview" class="device-preview" alt="Preview of the first selected photo" hidden>' +
    (note ? '' : '<label>Camera style<select name="style" id="photo-style"><option value="none">Natural</option>' +
      '<option value="sepia(0.28) saturate(0.9)">Warm film</option><option value="grayscale(1)">Black and white</option></select></label>') +
    '<p class="helper">' + (note ? 'Guests in the wedding can read your note as soon as you post it.' : shotLabel()) + '</p>',
    note ? 'Post note' : 'Add to the roll', note ? 'note' : batch ? 'batch-photo' : 'photo') +
    (batch ? '<p id="upload-progress" class="helper" role="status" hidden></p>' : ''));
  if (capture) $('image-input').click();
}

async function compressed(file, filter) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('This browser could not open the photo. Try a JPEG or PNG.');
  }
  try {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    if (filter) context.filter = filter;
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.86));
    if (!blob) throw new Error('Could not prepare this photo for upload.');
    return blob;
  } finally {
    bitmap.close();
  }
}

function lightbox(id) {
  const index = state.photos.findIndex(photo => photo.id === id);
  if (index < 0) return;
  lightboxId = id;
  const photo = state.photos[index];
  show('Photo by ' + escape(photo.name), '<img class="photo-large" src="' + media(id) + '" alt="Wedding photo by ' +
    escape(photo.name) + '"><div class="actions">' +
    (index > 0 ? button('Previous', 'photo', 'ghost', '', 'data-id="' + state.photos[index - 1].id + '"') : '') +
    (index + 1 < state.photos.length ? button('Next', 'photo', 'ghost', '', 'data-id="' + state.photos[index + 1].id + '"') : '') +
    '<a class="button primary" href="' + media(id) + '?download" download>Download</a>' +
    (state.role === 'host' ? button('Delete', 'delete', 'ghost', '', 'data-id="' + id + '"') : '') + '</div>');
}

function recap() {
  const ordered = [...state.photos].reverse();
  const total = Math.min(ordered.length, 24);
  const photos = Array.from({length: total}, (_, index) => ordered[Math.round(index * (ordered.length - 1) / Math.max(1, total - 1))]);
  let index = 0;
  show('Wedding recap', '<img class="photo-large" id="recap-frame" alt="Wedding recap photo"><div class="actions">' +
    button('Pause', 'recap-pause') + button('Save recap video', 'recap-save', 'primary') + '</div>');
  const advance = () => {
    $('recap-frame').src = media(photos[index].id);
    index = (index + 1) % photos.length;
  };
  advance();
  currentRecap = {photos, advance, interval: setInterval(advance, 1500)};
}

async function recordRecap(photos) {
  if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) {
    throw new Error('This browser can watch the recap. To save it as a video, try a recent version of Chrome or Safari.');
  }
  const candidate = ['video/mp4', 'video/webm;codecs=vp8', 'video/webm'].find(type => MediaRecorder.isTypeSupported(type));
  if (!candidate) throw new Error('Video export is unavailable in this browser.');
  const canvas = document.createElement('canvas');
  canvas.width = 960;
  canvas.height = 720;
  const context = canvas.getContext('2d');
  const stream = canvas.captureStream(24);
  try {
    const recorder = new MediaRecorder(stream, {mimeType: candidate, videoBitsPerSecond: 2_000_000});
    const chunks = [];
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    const finished = new Promise(resolve => { recorder.onstop = resolve; });
    const images = await Promise.all(photos.map(async photo => {
      const img = new Image();
      img.src = media(photo.id);
      await img.decode();
      return img;
    }));
    recorder.start();
    try {
      for (const image of images) {
        const scale = Math.min(canvas.width / image.width, canvas.height / image.height);
        context.fillStyle = '#211819';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(image, (canvas.width - image.width * scale) / 2,
          (canvas.height - image.height * scale) / 2, image.width * scale, image.height * scale);
        await new Promise(resolve => setTimeout(resolve, 1250));
      }
    } finally {
      if (recorder.state !== 'inactive') recorder.stop();
    }
    await finished;
    const blob = new Blob(chunks, {type: candidate});
    if (!blob.size) throw new Error('Video export did not finish. Try again with this tab open.');
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'wedding-recap.' + (candidate.startsWith('video/mp4') ? 'mp4' : 'webm');
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } finally {
    stream.getTracks().forEach(track => track.stop());
  }
}

async function submitBatch(target) {
  const input = target.elements.file;
  const style = target.elements.style;
  const progress = $('upload-progress');
  const submitter = target.querySelector('button[type="submit"]');
  if (!uploadBatch) {
    const files = Array.from(input.files);
    if (!files.length) throw new Error('Choose at least one photo.');
    if (files.length > state.remaining) {
      throw new Error('Choose up to ' + state.remaining + ' photos. Each photo uses one shot.');
    }
    uploadBatch = {
      entries: files.map(file => ({file, id: crypto.randomUUID().replaceAll('-', '')})),
      filter: style.value,
      saved: 0
    };
  }
  const batch = uploadBatch;
  const total = batch.entries.length;
  input.disabled = true;
  style.disabled = true;
  progress.hidden = false;
  try {
    while (batch.saved < total) {
      progress.textContent = 'Uploading photo ' + (batch.saved + 1) + ' of ' + total + '…';
      const entry = batch.entries[batch.saved];
      const body = new FormData();
      body.set('file', await compressed(entry.file, batch.filter), 'wedding.jpg');
      body.set('uploadId', entry.id);
      await request('photo', body);
      batch.saved++;
    }
  } catch (failure) {
    progress.textContent = batch.saved + ' of ' + total + ' photos confirmed.';
    submitter.textContent = 'Retry remaining photos';
    await refresh().catch(() => {});
    throw failure;
  } finally {
    input.disabled = false;
    style.disabled = batch.saved < total;
  }
  await refresh().catch(() => {});
  dialog.close();
  toast(total === 1 ? 'Photo added to the roll.' : total + ' photos added to the roll.');
}

async function submit(event) {
  const target = event.target;
  if (!target.matches('[data-form]')) return;
  event.preventDefault();
  const kind = target.dataset.form;
  const submitter = event.submitter || target.querySelector('button[type="submit"]');
  const error = target.querySelector('.error');
  const values = new FormData(target);
  const data = Object.fromEntries(values);
  error.hidden = true;
  if (submitter) submitter.disabled = true;
  const close = dialog.querySelector('[data-action="close"]');
  if (close) close.disabled = true;
  try {
    if (kind === 'batch-photo') {
      await submitBatch(target);
      return;
    }
    if (kind === 'setup' || kind === 'settings') {
      for (const key of ['ends', 'reveal']) if (data[key]) data[key] = new Date(data[key]).toISOString();
    }
    if (kind === 'join') data.invite = invite;
    if (kind === 'photo' || kind === 'note') {
      if (data.file?.size) values.set('file', await compressed(data.file, data.style), 'wedding.jpg');
      else values.delete('file');
    }
    const result = await request(kind, kind === 'photo' || kind === 'note' ? values : data);
    if (result.recoveryCode) {
      show('Save your recovery code', '<div class="clipboard"><p>Use this code to open host settings on a new device. Anyone with the code can manage the wedding.</p>' +
        '<label>Host recovery code<input id="copy-value" readonly value="' + result.recoveryCode + '"></label>' +
        '<div class="actions">' + button('Copy code', 'copy', 'primary') + button('Done', 'close') + '</div></div>');
      await refresh().catch(() => toast('Wedding created. Reload this page to open the roll.'));
    } else {
      await refresh().catch(() => toast('Saved. Reload this page to see the update.'));
      dialog.close();
      const messages = {photo: 'Photo added to the roll.', note: 'Note posted.', settings: 'Settings saved.', join: 'You joined the wedding.', 'host-login': 'Host access unlocked.'};
      toast(messages[kind] || 'Saved.');
    }
  } catch (failure) {
    error.textContent = failure.message;
    error.hidden = false;
  } finally {
    if (submitter) submitter.disabled = false;
    if (close) close.disabled = false;
  }
}

async function act(event) {
  const control = event.target.closest('[data-action]');
  if (!control) return;
  const {action, id} = control.dataset;
  try {
    switch (action) {
      case 'overview': case 'album': case 'book':
        section = action;
        render();
        [...$('navigation').querySelectorAll('button')].find(item => item.dataset.action === action)?.focus();
        if (action !== 'overview') $(action).scrollIntoView({block: 'start'});
        break;
      case 'setup': settings(false); break;
      case 'settings': settings(true); break;
      case 'invite': invites(); break;
      case 'print': window.print(); break;
      case 'copy': {
        const input = $('copy-value');
        input.select();
        try {
          await navigator.clipboard.writeText(input.value);
          control.textContent = 'Copied';
        } catch {
          control.textContent = 'Select and copy';
        }
        break;
      }
      case 'rotate':
        if (confirm('Replace the invitation? Existing guests can still use the roll. New guests will need the new link or QR code.')) {
          await request('rotate-invite', {});
          await refresh();
          invites();
        }
        break;
      case 'join':
        show('Join the wedding', form('<label>Your name<input name="name" required maxlength="42" autocomplete="name"></label>', 'Join as a guest', 'join'));
        break;
      case 'login':
        show('Host access', form('<label>Host recovery code<input name="code" required autocomplete="off" autocapitalize="off" spellcheck="false"></label>', 'Unlock host settings', 'host-login'));
        break;
      case 'logout':
        await request('leave-host', {});
        section = 'overview';
        dialog.close();
        await refresh();
        break;
      case 'upload': case 'capture': case 'note': photoForm(action === 'capture', action === 'note'); break;
      case 'photo': lightbox(id); break;
      case 'delete': case 'hide': case 'show':
        if (action === 'delete' && !confirm('Permanently delete this contribution?')) break;
        await request('moderate', {id, action});
        if (dialog.open) dialog.close();
        await refresh();
        break;
      case 'recap': recap(); break;
      case 'recap-pause':
        if (currentRecap.interval) {
          clearInterval(currentRecap.interval);
          currentRecap.interval = null;
          control.textContent = 'Play';
        } else {
          currentRecap.interval = setInterval(currentRecap.advance, 1500);
          control.textContent = 'Pause';
        }
        break;
      case 'recap-save':
        control.disabled = true;
        control.textContent = 'Preparing video…';
        try { await recordRecap(currentRecap.photos); }
        finally {
          control.disabled = false;
          control.textContent = 'Save recap video';
        }
        break;
      case 'close': dialog.close(); break;
      case 'retry': await refresh(); break;
    }
  } catch (error) {
    if (dialog.open) {
      let notice = dialog.querySelector('.error');
      if (!notice) {
        notice = document.createElement('p');
        notice.className = 'error';
        notice.setAttribute('role', 'alert');
        dialog.querySelector('.dialog-body').append(notice);
      }
      notice.textContent = error.message;
      notice.hidden = false;
    } else toast(error.message);
  }
}

async function updatePreview() {
  const input = $('image-input');
  const img = $('upload-preview');
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
  img.hidden = true;
  const file = input.files[0];
  if (!file) return;
  const filter = $('photo-style')?.value;
  let url;
  try {
    const blob = await compressed(file, filter);
    if (!dialog.open || $('upload-preview') !== img || input.files[0] !== file || $('photo-style')?.value !== filter) return;
    url = URL.createObjectURL(blob);
    previewUrl = url;
    img.src = url;
    img.hidden = false;
  } catch (error) {
    if (url) URL.revokeObjectURL(url);
    if ($('upload-preview') === img) {
      const notice = dialog.querySelector('.error');
      notice.textContent = error.message;
      notice.hidden = false;
    }
  }
}

dialog.addEventListener('close', () => {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
  lightboxId = undefined;
  if (currentRecap) clearInterval(currentRecap.interval);
  currentRecap = null;
});
dialog.addEventListener('cancel', event => {
  if (dialog.querySelector('[data-action="close"]:disabled')) event.preventDefault();
});
dialog.addEventListener('keydown', event => {
  if (!lightboxId || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
  const index = state.photos.findIndex(photo => photo.id === lightboxId);
  const target = state.photos[index + (event.key === 'ArrowLeft' ? -1 : 1)];
  if (target) {
    event.preventDefault();
    lightbox(target.id);
  }
});
document.addEventListener('submit', submit);
document.addEventListener('click', act);
document.addEventListener('change', event => {
  if (event.target.id === 'image-input' && $('upload-progress')) {
    uploadBatch = null;
    const count = event.target.files.length;
    const progress = $('upload-progress');
    progress.hidden = !count;
    progress.textContent = count === 1 ? '1 photo selected.' : count + ' photos selected.';
    const form = event.target.form;
    form.elements.style.disabled = false;
    form.querySelector('button[type="submit"]').textContent = 'Add to the roll';
    form.querySelector('.error').hidden = true;
  }
  if (['image-input', 'photo-style'].includes(event.target.id)) updatePreview();
});
refresh().catch(error => {
  workspace.innerHTML = '<section class="card full"><p role="alert">' + escape(error.message) + '</p>' +
    '<div class="actions">' + button('Try again', 'retry', 'primary') + '</div></section>';
});
setInterval(() => {
  if (state?.exists && !dialog.open && !document.hidden) refresh().catch(() => {});
}, 30_000);

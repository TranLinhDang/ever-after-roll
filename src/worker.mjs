const stateKey = 'wedding.json';
const maxImage = 5_000_000;
const token = () => crypto.randomUUID().replaceAll('-', '');
const iso = () => new Date().toISOString();
const validToken = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const clean = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const hash = async value => Array.from(new Uint8Array(await crypto.subtle.digest(
  'SHA-256', new TextEncoder().encode(value)
)), byte => byte.toString(16).padStart(2, '0')).join('');
const privacy = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex, nofollow',
  'content-security-policy': "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'self'; form-action 'self'"
};
const output = (data, status = 200, headers = {}) => Response.json(data, {status, headers: {...privacy, ...headers}});
class RequestError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function cookie(request, name) {
  return (request.headers.get('cookie') || '').split(';').map(item => item.trim())
    .find(item => item.startsWith(name + '='))?.slice(name.length + 1);
}

function session(request, name, value) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return name + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000' + secure;
}

async function read(bucket) {
  const object = await bucket.get(stateKey);
  return object ? {state: await object.json(), etag: object.etag} : {state: null};
}

async function change(bucket, update) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const {state, etag} = await read(bucket);
    const result = await update(state);
    const saved = await bucket.put(stateKey, JSON.stringify(result.state), {
      onlyIf: etag ? {etagMatches: etag} : {etagDoesNotMatch: '*'},
      httpMetadata: {contentType: 'application/json'}
    });
    if (saved) return result;
  }
  throw new RequestError('The roll is busy. Please try again.', 503);
}

async function viewer(request, state) {
  if (!state) return {};
  const host = cookie(request, 'roll_host');
  if (validToken(host) && await hash(host) === state.hostHash) return {host: true};
  const guest = cookie(request, 'roll_guest');
  return validToken(guest) && state.guests[guest] ? {guest, name: state.guests[guest]} : {};
}

function settings(data) {
  const title = clean(data.title, 75);
  const venue = clean(data.venue, 85);
  const date = clean(data.date, 10);
  const shots = Number(data.shots);
  const ends = data.ends ? new Date(data.ends) : null;
  const reveal = data.reveal ? new Date(data.reveal) : null;
  if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date))) {
    throw new RequestError('Enter your names and wedding date.');
  }
  if (!Number.isInteger(shots) || shots < 1 || shots > 100) {
    throw new RequestError('Choose a shot limit between 1 and 100.');
  }
  if ((ends && !Number.isFinite(+ends)) || (reveal && !Number.isFinite(+reveal))) {
    throw new RequestError('Choose valid closing and reveal times.');
  }
  return {title, venue, date, shots, ends: ends?.toISOString() || '', reveal: reveal?.toISOString() || '',
    visibility: data.visibility === 'own' ? 'own' : 'shared'};
}

const isOpen = config => !config.ends || Date.now() < Date.parse(config.ends);
const isVisible = (state, who, photo) => who.host || (
  who.guest && (!state.config.reveal || Date.now() >= Date.parse(state.config.reveal)) &&
  (state.config.visibility === 'shared' || photo.by === who.guest)
);
const canSetUp = (request, env) => env.LOCAL_PREVIEW === '1' || Boolean(request.headers.get('oai-authenticated-user-id'));
const safeEntry = ({by, ...entry}) => entry;
const usedShots = (state, guest) => state.shotCounts[guest] || 0;
function view(request, env, state, who, invite) {
  if (!state) return {exists: false, setup: canSetUp(request, env)};
  const canJoin = invite === state.invite;
  if (!who.host && !who.guest) {
    return {exists: true, canJoin, config: canJoin ? state.config : null};
  }
  const photos = state.photos.filter(photo => isVisible(state, who, photo)).map(safeEntry);
  const notes = state.notes.filter(note => who.host || !note.hidden).map(safeEntry);
  return {
    exists: true, role: who.host ? 'host' : 'guest', config: state.config, name: who.name,
    open: isOpen(state.config), revealed: !state.config.reveal || Date.now() >= Date.parse(state.config.reveal),
    remaining: who.guest ? Math.max(0, state.config.shots - usedShots(state, who.guest)) : null,
    photos, notes, invite: who.host ? state.invite : undefined,
    guests: who.host ? Object.keys(state.guests).length : undefined
  };
}

async function boundedBody(request, limit) {
  if (Number(request.headers.get('content-length')) > limit) {
    throw new RequestError('That submission is too large.', 413);
  }
  const chunks = [];
  const reader = request.body?.getReader();
  let size = 0;
  if (reader) {
    try {
      while (true) {
        const {value, done} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          await reader.cancel();
          throw new RequestError('That submission is too large.', 413);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  return new Blob(chunks, {type: request.headers.get('content-type') || ''});
}

async function json(request) {
  const data = await (await boundedBody(request, 10_000)).text();
  try {
    const value = JSON.parse(data);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new RequestError('We could not read that submission.');
  }
}

async function imageBytes(file) {
  if (!file || typeof file === 'string' || !file.size) return null;
  if (file.size > maxImage) throw new RequestError('Choose a photo smaller than 5 MB.', 413);
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (file.type !== 'image/jpeg' || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255) {
    throw new RequestError('Choose a readable JPEG photo.');
  }
  return buffer;
}

async function contribution(request, env, who, isPhoto) {
  if (!who.guest) throw new RequestError('Join using your guest invitation first.', 403);
  let form;
  const body = await boundedBody(request, maxImage + 30_000);
  try {
    form = await new Response(body).formData();
  } catch {
    throw new RequestError('We could not read that upload.');
  }
  const bytes = await imageBytes(form.get('file'));
  const message = clean(form.get('message'), 700);
  if (isPhoto && !bytes) throw new RequestError('Choose a photo first.');
  if (!isPhoto && !message) throw new RequestError('Write a message for the couple.');
  const id = token();
  if (bytes) await env.BUCKET.put('photo/' + id, bytes, {httpMetadata: {contentType: 'image/jpeg'}});
  try {
    await change(env.BUCKET, state => {
      if (!state.guests[who.guest]) throw new RequestError('Join again using your guest invitation.', 403);
      const entry = {id, by: who.guest, name: who.name, time: iso()};
      if (isPhoto) {
        if (!isOpen(state.config)) throw new RequestError('The wedding roll has closed.');
        if (state.photos.length >= 2500) throw new RequestError('The wedding roll is full.');
        const used = usedShots(state, who.guest);
        if (used >= state.config.shots) throw new RequestError('You have used all your shots.');
        state.shotCounts[who.guest] = used + 1;
        state.photos.unshift(entry);
      } else {
        if (state.notes.filter(note => note.by === who.guest).length >= 8 || state.notes.length >= 800) {
          throw new RequestError('The guest book has reached its message limit.');
        }
        state.notes.unshift({...entry, message, hasPhoto: Boolean(bytes), hidden: false});
      }
      return {state};
    });
  } catch (error) {
    // An unknown storage error may have committed the metadata. Keep the object in that case.
    if (bytes && error instanceof RequestError) await env.BUCKET.delete('photo/' + id);
    throw error;
  }
  return output({id}, 201);
}

async function api(request, env, url) {
  if (!env.BUCKET) throw new RequestError('Wedding storage is temporarily unavailable.', 503);
  if (request.method === 'POST' && request.headers.get('origin') !== url.origin) {
    throw new RequestError('Open the wedding site to make this change.', 403);
  }
  const path = url.pathname;
  const {state} = await read(env.BUCKET);
  const who = await viewer(request, state);
  if (request.method === 'GET' && path === '/api/wedding') {
    return output(view(request, env, state, who, url.searchParams.get('invite')));
  }
  if (request.method === 'GET' && path.startsWith('/media/')) {
    const id = path.slice(7);
    const photo = validToken(id) && state?.photos.find(entry => entry.id === id);
    const note = validToken(id) && state?.notes.find(entry => entry.id === id && entry.hasPhoto);
    if (!(photo && isVisible(state, who, photo)) && !(note && (who.host || (who.guest && !note.hidden)))) {
      throw new RequestError('Photo unavailable.', 404);
    }
    const object = await env.BUCKET.get('photo/' + id);
    if (!object) throw new RequestError('Photo unavailable.', 404);
    const headers = {...privacy, 'content-type': 'image/jpeg'};
    if (url.searchParams.has('download')) headers['content-disposition'] = 'attachment; filename="wedding-' + id + '.jpg"';
    return new Response(object.body, {headers});
  }
  if (request.method !== 'POST') throw new RequestError('Page unavailable.', 404);

  if (path === '/api/setup') {
    if (!canSetUp(request, env)) throw new RequestError('Open the owner’s private Site to set up the wedding.', 403);
    const config = settings(await json(request));
    const recoveryCode = token();
    const hostHash = await hash(recoveryCode);
    await change(env.BUCKET, current => {
      if (current) throw new RequestError('This wedding is already set up.', 409);
      return {state: {config, hostHash, invite: token(), guests: {}, shotCounts: {}, photos: [], notes: []}};
    });
    return output({recoveryCode}, 201, {'set-cookie': session(request, 'roll_host', recoveryCode)});
  }
  if (!state) throw new RequestError('The wedding has not been set up yet.', 404);
  if (path === '/api/host-login') {
    const {code} = await json(request);
    if (!validToken(code) || await hash(code) !== state.hostHash) {
      throw new RequestError('That recovery code does not match.', 403);
    }
    return output({}, 200, {'set-cookie': session(request, 'roll_host', code)});
  }
  if (path === '/api/join') {
    const {invite, name} = await json(request);
    const displayName = clean(name, 42);
    if (!displayName) throw new RequestError('Enter the name you want guests to see.');
    const guest = who.guest || token();
    await change(env.BUCKET, current => {
      if (current.invite !== invite) throw new RequestError('This invitation is no longer valid.', 403);
      if (!current.guests[guest] && Object.keys(current.guests).length >= 600) {
        throw new RequestError('The wedding has reached its guest limit.');
      }
      current.guests[guest] = displayName;
      return {state: current};
    });
    return output({}, 200, {'set-cookie': session(request, 'roll_guest', guest)});
  }
  if (path === '/api/leave-host') {
    return output({}, 200, {'set-cookie': 'roll_host=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'});
  }
  if (path === '/api/photo' || path === '/api/note') return contribution(request, env, who, path === '/api/photo');
  if (!who.host) throw new RequestError('Only the host can make this change.', 403);
  if (path === '/api/settings') {
    const config = settings(await json(request));
    await change(env.BUCKET, current => {
      current.config = config;
      return {state: current};
    });
    return output({});
  }
  if (path === '/api/rotate-invite') {
    await change(env.BUCKET, current => {
      current.invite = token();
      return {state: current};
    });
    return output({});
  }
  if (path === '/api/moderate') {
    const {id, action} = await json(request);
    const result = await change(env.BUCKET, current => {
      const note = current.notes.find(entry => entry.id === id);
      const photo = current.photos.find(entry => entry.id === id);
      if (!note && !photo) throw new RequestError('That contribution is already gone.', 404);
      if (action === 'delete') {
        current.notes = current.notes.filter(entry => entry.id !== id);
        current.photos = current.photos.filter(entry => entry.id !== id);
      } else if (note && (action === 'hide' || action === 'show')) {
        note.hidden = action === 'hide';
      } else {
        throw new RequestError('Unknown moderation action.');
      }
      return {state: current, removeFile: action === 'delete' && (photo || note?.hasPhoto)};
    });
    if (result.removeFile) await env.BUCKET.delete('photo/' + id);
    return output({});
  }
  throw new RequestError('Page unavailable.', 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/media/')) return await api(request, env, url);
      const asset = Object.hasOwn(assets, url.pathname) && assets[url.pathname];
      if (!asset || !['HEAD', 'GET'].includes(request.method)) return output({error: 'Page unavailable.'}, 404);
      const [type, body] = asset;
      return new Response(request.method === 'HEAD' ? null : body, {headers: {...privacy, 'content-type': type}});
    } catch (error) {
      if (error instanceof RequestError) return output({error: error.message}, error.status);
      console.error(error);
      return output({error: 'Something went wrong. Please try again.'}, 500);
    }
  }
};

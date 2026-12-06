import {createServer} from 'node:http';
import {Readable} from 'node:stream';
import {mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import worker from './dist/server/index.js';

const dataDir = resolve(process.env.WEDDING_DATA_DIR || '.local-data');
const port = Number(process.env.PORT || 4173);
mkdirSync(dataDir, {recursive: true});

function path(key) {
  return resolve(dataDir, encodeURIComponent(key));
}

function stored(key) {
  try {
    return readFileSync(path(key));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

const etag = value => createHash('sha256').update(value).digest('hex');
const bucket = {
  async get(key) {
    const value = stored(key);
    return value && {etag: etag(value), body: value, json: async () => JSON.parse(value)};
  },
  async put(key, body, {onlyIf} = {}) {
    const current = stored(key);
    if (onlyIf?.etagMatches && (!current || etag(current) !== onlyIf.etagMatches)) return null;
    if (onlyIf?.etagDoesNotMatch === '*' && current) return null;
    const value = Buffer.from(body);
    const temp = path(key) + '.new';
    writeFileSync(temp, value);
    renameSync(temp, path(key));
    return {etag: etag(value)};
  },
  async delete(key) {
    try {
      unlinkSync(path(key));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
};

createServer(async (incoming, outgoing) => {
  try {
    const init = {method: incoming.method, headers: incoming.headers};
    if (incoming.method !== 'GET' && incoming.method !== 'HEAD') {
      init.body = Readable.toWeb(incoming);
      init.duplex = 'half';
    }
    const origin = 'http://' + incoming.headers.host;
    const response = await worker.fetch(new Request(origin + incoming.url, init), {BUCKET: bucket, LOCAL_PREVIEW: '1'});
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) Readable.fromWeb(response.body).pipe(outgoing);
    else outgoing.end();
  } catch (error) {
    console.error(error);
    outgoing.writeHead(500).end('Local preview error');
  }
}).listen(port, '127.0.0.1', () => console.log('Local preview at http://127.0.0.1:' + port));

// This format is the single-sample fMP4 packet emitted by sessionMux and
// go2rtc's pinned MP4 library. It is not the go2rtc proxy wire format.
export interface Box {
  type: string;
  start: number;
  body: number;
  end: number;
}
interface Track {
  id: number;
  timescale: number;
  codec: string;
}

function invalid(): never {
  throw new Error('recordingMediaInvalid');
}

function readBox(data: Buffer, start: number, end: number): Box {
  if (end - start < 8) invalid();
  const length = data.readUInt32BE(start);
  if (length < 8 || length > end - start) invalid();
  return { type: data.toString('latin1', start + 4, start + 8), start, body: start + 8, end: start + length };
}

export function boxes(data: Buffer, start = 0, end = data.length) {
  const list: Box[] = [];
  while (start < end) {
    if (list.length === 32) invalid();
    const box = readBox(data, start, end);
    list.push(box);
    start = box.end;
  }
  return list;
}

// go2rtc may flush several complete fragments in one WebSocket message when
// samples arrive before the MSE writer is attached.
export function go2rtcFragments(data: Buffer): Buffer[] {
  const fragments = [];
  for (let start = 0; start < data.length;) {
    if (fragments.length === 256) invalid();
    const moof = readBox(data, start, data.length);
    const mdat = readBox(data, moof.end, data.length);
    if (moof.type !== 'moof' || mdat.type !== 'mdat') invalid();
    fragments.push(data.subarray(start, mdat.end));
    start = mdat.end;
  }
  return fragments;
}

export function children(data: Buffer, box: Box) {
  return boxes(data, box.body, box.end);
}

export function one(list: Box[], type: string, length = 0) {
  const matches = list.filter(box => box.type === type);
  const box = matches[0];
  if (matches.length !== 1 || !box || box.end - box.body < length) return invalid();
  return box;
}

export function wrap(type: string, items: Buffer[]) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + items.reduce((sum, item) => sum + item.length, 0));
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, ...items]);
}

export function recordingInit(data: Buffer) {
  if (data.length > 256 * 1024) invalid();
  const root = boxes(data);
  const ftyp = one(root, 'ftyp', 8);
  const movie = children(data, one(root, 'moov'));
  if (root.length !== 2) invalid();
  const videoCodecs = ['avc1', 'hev1'];
  const audioCodecs = ['mp4a', 'Opus', 'fLaC'];
  const owned = movie
    .filter(box => box.type === 'trak')
    .map(box => {
      const track = children(data, box);
      const tkhd = one(track, 'tkhd', 20);
      const media = children(data, one(track, 'mdia'));
      const mdhd = one(media, 'mdhd', 20);
      const hdlr = one(media, 'hdlr', 12);
      const stbl = children(data, one(children(data, one(media, 'minf')), 'stbl'));
      const stsd = one(stbl, 'stsd', 16);
      if (data[tkhd.body] !== 0 || data[mdhd.body] !== 0 || data.readUInt32BE(stsd.body + 4) !== 1) invalid();
      const id = data.readUInt32BE(tkhd.body + 12);
      const timescale = data.readUInt32BE(mdhd.body + 12);
      const role = data.toString('latin1', hdlr.body + 8, hdlr.body + 12);
      const codec = data.toString('latin1', stsd.body + 12, stsd.body + 16);
      if (
        !timescale ||
        (role === 'vide'
          ? id !== 1 || !videoCodecs.includes(codec)
          : role !== 'soun' || id !== 2 || !audioCodecs.includes(codec))
      )
        invalid();
      return { box, track: { id, timescale, codec } };
    });
  const video = owned.find(item => item.track.id === 1)?.track;
  const audioEntry = owned.find(item => item.track.id === 2);
  if (!video || owned.length !== (audioEntry ? 2 : 1)) return invalid();
  const mvex = one(movie, 'mvex');
  const extensions = children(data, mvex);
  const tracks = new Set(
    extensions.map(box => {
      if (box.type !== 'trex' || box.end - box.body !== 24) return invalid();
      return data.readUInt32BE(box.body + 4);
    }),
  );
  if (extensions.length !== owned.length || !owned.every(item => tracks.has(item.track.id))) invalid();

  const bytes = (box: Box) => data.subarray(box.start, box.end);
  return {
    video,
    audio: audioEntry?.track,
    bytes(withAudio: boolean) {
      if (withAudio || !audioEntry) return data;
      const videoOnly = movie
        .filter(box => box !== audioEntry.box)
        .map(box =>
          box === mvex
            ? wrap('mvex', extensions.filter(extension => data.readUInt32BE(extension.body + 4) === 1).map(bytes))
            : bytes(box),
        );
      return Buffer.concat([bytes(ftyp), wrap('moov', videoOnly)]);
    },
  };
}

function randomAccess(data: Buffer, offset: number, video: Track) {
  for (let count = 0; offset + 4 < data.length && count < 256; count++) {
    const size = data.readUInt32BE(offset);
    offset += 4;
    if (size < 1 || size > data.length - offset) return false;
    const first = data[offset]!;
    if (
      video.codec === 'avc1' ? (first & 31) === 5 : size > 1 && ((first >> 1) & 63) >= 16 && ((first >> 1) & 63) <= 21
    )
      return true;
    offset += size;
  }
  return false;
}

export function recordingFragment(data: Buffer) {
  const root = boxes(data);
  const moof = root[0];
  const mdat = root[1];
  if (root.length !== 2 || moof?.type !== 'moof' || mdat?.type !== 'mdat') return invalid();
  const movie = children(data, moof);
  const mfhd = one(movie, 'mfhd', 8);
  const track = children(data, one(movie, 'traf'));
  const tfhd = one(track, 'tfhd', 20);
  const tfdt = one(track, 'tfdt', 12);
  const trun = one(track, 'trun', 12);
  const id = data.readUInt32BE(tfhd.body + 4);
  const duration = data.readUInt32BE(tfhd.body + 8);
  const flags = data.readUInt32BE(tfhd.body + 16);
  if (
    movie.length !== 2 ||
    track.length !== 3 ||
    data.readUInt32BE(tfhd.body) !== 0x020038 ||
    data.readUInt32BE(tfdt.body) !== 0x01000000 ||
    data.readUInt32BE(trun.body) !== 1 ||
    data.readUInt32BE(trun.body + 4) !== 1 ||
    data.readUInt32BE(trun.body + 8) !== mdat.body ||
    data.readUInt32BE(tfhd.body + 12) !== mdat.end - mdat.body ||
    mdat.end === mdat.body ||
    !duration
  )
    invalid();
  const dts = data.readBigUInt64BE(tfdt.body + 4);
  return {
    id,
    dts,
    duration: BigInt(duration),
    sample: data.subarray(mdat.body),
    keyframe: (video: Track) => id === video.id && flags === 0x02000000 && randomAccess(data, mdat.body, video),
    rebase(origin: bigint, sequence: number) {
      // Copy just the headers. The immutable sample is shared with the live sink.
      const head = Buffer.from(data.subarray(0, mdat.body));
      head.writeUInt32BE(sequence, mfhd.body + 4);
      head.writeBigUInt64BE(dts - origin, tfdt.body + 4);
      return [head, data.subarray(mdat.body)];
    },
  };
}

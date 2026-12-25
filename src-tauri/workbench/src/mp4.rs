//! Bounded ISO BMFF metadata check before publishing a video. This is not a decoder.
use anyhow::{bail, ensure, Context, Result};

fn u32_at(bytes: &[u8], at: usize) -> Result<u32> {
    Ok(u32::from_be_bytes(
        bytes
            .get(at..at + 4)
            .context("Truncated MP4 field")?
            .try_into()?,
    ))
}

fn boxes(mut bytes: &[u8]) -> impl Iterator<Item = Result<(&[u8], &[u8])>> {
    std::iter::from_fn(move || {
        if bytes.is_empty() {
            return None;
        }
        let rest = std::mem::take(&mut bytes);
        Some((|| {
            let kind = rest.get(4..8).context("Truncated MP4 box")?;
            let (header, size) = match u32_at(rest, 0)? {
                0 => (8, rest.len()),
                1 => (
                    16,
                    usize::try_from(u64::from_be_bytes(
                        rest.get(8..16)
                            .context("Missing extended MP4 size")?
                            .try_into()?,
                    ))?,
                ),
                size => (8, size as usize),
            };
            let payload = rest.get(header..size).context("Invalid MP4 box length")?;
            bytes = &rest[size..];
            Ok((kind, payload))
        })())
    })
}

fn find<'a>(bytes: &'a [u8], wanted: &[u8]) -> Result<&'a [u8]> {
    for item in boxes(bytes) {
        let (kind, payload) = item?;
        if kind == wanted {
            return Ok(payload);
        }
    }
    bail!("Missing MP4 metadata")
}

pub(super) fn metadata(bytes: &[u8]) -> Result<(u32, u32, Option<u64>)> {
    let (mut file_type, mut media, mut movie) = (false, false, None);
    for item in boxes(bytes) {
        let (kind, payload) = item?;
        match kind {
            b"ftyp" => file_type = payload.len() >= 8,
            b"mdat" => media |= !payload.is_empty(),
            b"moov" => movie = Some(payload),
            _ => (),
        }
    }
    ensure!(file_type && media, "Missing MP4 type or media data");
    let movie = movie.context("Missing movie box")?;
    let header = find(movie, b"mvhd")?;
    let (scale, ticks) = match header.first() {
        Some(0) => (u32_at(header, 12)?, u32_at(header, 16)? as u64),
        Some(1) => (
            u32_at(header, 20)?,
            u64::from_be_bytes(
                header
                    .get(24..32)
                    .context("Truncated duration")?
                    .try_into()?,
            ),
        ),
        _ => bail!("Unknown movie header"),
    };
    ensure!(scale != 0, "Invalid MP4 time scale");
    // Fragmented streams can defer duration to the fragment index.
    let duration = if ticks == 0 || ticks == u64::MAX || ticks == u32::MAX as u64 {
        None
    } else {
        ticks.checked_mul(1000).map(|n| n / u64::from(scale))
    };
    for item in boxes(movie) {
        let (kind, track) = item?;
        if kind != b"trak" {
            continue;
        }
        let handler = find(find(track, b"mdia")?, b"hdlr")?;
        if handler.get(8..12) != Some(b"vide") {
            continue;
        }
        let track_header = find(track, b"tkhd")?;
        let at = match track_header.first() {
            Some(0) => 76,
            Some(1) => 88,
            _ => bail!("Unknown video track header"),
        };
        let width = u32_at(track_header, at)? >> 16;
        let height = u32_at(track_header, at + 4)? >> 16;
        if width > 0 && height > 0 {
            return Ok((width, height, duration));
        }
    }
    bail!("MP4 has no video track with valid dimensions")
}

#[cfg(test)]
mod tests {
    use super::*;
    fn atom(kind: &[u8], data: &[u8]) -> Vec<u8> {
        [&((data.len() + 8) as u32).to_be_bytes()[..], kind, data].concat()
    }
    #[test]
    fn requires_video_and_data_and_handles_truncation() {
        let mut mvhd = [0; 20];
        mvhd[12..16].copy_from_slice(&1000u32.to_be_bytes());
        mvhd[16..20].copy_from_slice(&4200u32.to_be_bytes());
        let mut tkhd = [0; 84];
        tkhd[76..78].copy_from_slice(&1280u16.to_be_bytes());
        tkhd[80..82].copy_from_slice(&720u16.to_be_bytes());
        let build = |handler| {
            let mdia = atom(b"mdia", &atom(b"hdlr", handler));
            let track = atom(b"trak", &[atom(b"tkhd", &tkhd), mdia].concat());
            [
                atom(b"ftyp", b"mp42isom"),
                atom(b"moov", &[atom(b"mvhd", &mvhd), track].concat()),
                atom(b"mdat", b"data"),
            ]
            .concat()
        };
        let bytes = build(b"12345678vide");
        assert_eq!(metadata(&bytes).unwrap(), (1280, 720, Some(4200)));
        for length in 0..bytes.len() {
            assert!(metadata(&bytes[..length]).is_err());
        }
        assert!(metadata(&build(b"12345678soun")).is_err());
        assert!(metadata(b"\0\0\0\x0cftypmp42").is_err());
    }
}

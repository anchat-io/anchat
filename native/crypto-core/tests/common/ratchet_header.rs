//! The ratchet header's plaintext bytes.
//!
//! The protocol says WHAT the encrypted header binds (ratchet keys, PN, N,
//! version; the sender's device id inside it) and that it is sealed
//! `nonce24 ∥ secretbox(header_key, nonce, header)` under a random nonce. It
//! does NOT give a byte layout. The layout below is the only definition there is,
//! `encodeHeader` in `src/data/crypto/v2/ratchetHeader.ts`, restated so the
//! pinned sealed headers can be rebuilt byte for byte here:
//!
//!   version(1)=2 ∥ suite(1) ∥ LP32(ratchet_pub 32) ∥ LP32(mlkem_ratchet_pub 1184)
//!   ∥ LP32(kem_ct 1088) ∥ u32be PN ∥ u32be N ∥ LP32(device_id utf-8)
//!   ∥ LP32(zero pad to a 64-byte id slot)
//!
//! where LP32(x) = u32be(len x) ∥ x. One size whatever the id.

pub const WIRE_VERSION: u8 = 2;
const ID_SLOT: usize = 64;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Header {
    pub suite: u8,
    pub ratchet_pub: Vec<u8>,
    pub mlkem_pub: Vec<u8>,
    pub kem_ct: Vec<u8>,
    pub pn: u32,
    pub n: u32,
    pub device_id: String,
}

fn lp32(out: &mut Vec<u8>, x: &[u8]) {
    out.extend_from_slice(&(x.len() as u32).to_be_bytes());
    out.extend_from_slice(x);
}

pub fn encode(hd: &Header) -> Vec<u8> {
    let id = hd.device_id.as_bytes();
    assert!(!id.is_empty() && id.len() <= ID_SLOT, "device id fits its slot");
    let mut out = vec![WIRE_VERSION, hd.suite];
    lp32(&mut out, &hd.ratchet_pub);
    lp32(&mut out, &hd.mlkem_pub);
    lp32(&mut out, &hd.kem_ct);
    out.extend_from_slice(&hd.pn.to_be_bytes());
    out.extend_from_slice(&hd.n.to_be_bytes());
    lp32(&mut out, id);
    lp32(&mut out, &vec![0u8; ID_SLOT - id.len()]);
    out
}

struct Reader<'a> {
    b: &'a [u8],
    at: usize,
}

impl Reader<'_> {
    fn take(&mut self, n: usize) -> &[u8] {
        assert!(self.at + n <= self.b.len(), "header truncated");
        let s = &self.b[self.at..self.at + n];
        self.at += n;
        s
    }
    fn u32(&mut self) -> u32 {
        u32::from_be_bytes(self.take(4).try_into().unwrap())
    }
    fn field(&mut self, expected: Option<usize>) -> Vec<u8> {
        let n = self.u32() as usize;
        if let Some(e) = expected {
            assert_eq!(n, e, "header field length");
        }
        self.take(n).to_vec()
    }
}

/// Decode, refusing any departure from the layout (version, lengths, pad, tail).
pub fn decode(plain: &[u8]) -> Header {
    let mut r = Reader { b: plain, at: 0 };
    assert_eq!(r.take(1)[0], WIRE_VERSION, "header version");
    let suite = r.take(1)[0];
    let ratchet_pub = r.field(Some(32));
    let mlkem_pub = r.field(Some(1184));
    let kem_ct = r.field(Some(1088));
    let pn = r.u32();
    let n = r.u32();
    let id = r.field(None);
    let pad = r.field(Some(ID_SLOT - id.len()));
    assert!(pad.iter().all(|b| *b == 0), "header pad is zero");
    assert_eq!(r.at, plain.len(), "no trailing bytes");
    Header {
        suite,
        ratchet_pub,
        mlkem_pub,
        kem_ct,
        pn,
        n,
        device_id: String::from_utf8(id).expect("device id is utf-8"),
    }
}

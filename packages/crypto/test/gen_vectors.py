# Generates test/vectors.json with an independent implementation (Python `cryptography`/OpenSSL).
# Usage: python3 gen_vectors.py > vectors.json
import json, hashlib, base64, unicodedata
from cryptography.hazmat.primitives.kdf.argon2 import Argon2id
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

def argon(pw, salt, m, t, p):
    return Argon2id(salt=salt, length=32, iterations=t, lanes=p, memory_cost=m).derive(unicodedata.normalize('NFKC', pw).encode())

def hkdf(key, salt, info, n):
    return HKDF(algorithm=hashes.SHA256(), length=n, salt=salt if salt else None, info=info).derive(key)

b64 = lambda b: base64.b64encode(b).decode()
out = {}
# small params (fast tests) and the production parameters
cases = [
  ("small", "correct horse battery staple", bytes(range(16)), 64, 2, 1, bytes(range(100,116))),
  ("prod",  "correct horse battery staple", bytes(range(16)), 65536, 3, 1, bytes(range(100,116))),
  ("unicode-nfkc", "ｐａｓｓｗ０ｒｄ-ünïcode-✓", bytes(range(16,32)), 64, 2, 1, bytes(range(200,216))),
]
for name, pw, salt, m, t, p, vsalt in cases:
    vk = argon(pw, salt, m, t, p)
    tag_full = hkdf(vk, b"", b"passw0rd vault tag", 32)
    tag16 = hkdf(vk, b"", b"passw0rd vault tag", 16)
    assert tag_full[:16] == tag16
    ek = hkdf(vk, vsalt, b"passw0rd entry encryption", 32)
    tag = tag16
    iv = bytes(range(50, 62))
    eid = "0123456789abcdef0123456789abcdef"
    aad = b"passw0rd:v2:entry\x00" + tag + eid.encode()
    pt = json.dumps({"title":"Example","username":"u","password":"p"}, separators=(',',':')).encode()
    ct = AESGCM(ek).encrypt(iv, pt, aad)
    kc_aad = b"passw0rd:v2:keycheck\x00" + tag
    kc_iv = bytes(range(70, 82))
    kc = kc_iv + AESGCM(ek).encrypt(kc_iv, b"passw0rd vault key check v2", kc_aad)
    out[name] = dict(password=pw, salt=b64(salt), m=m, t=t, p=p, vaultSalt=b64(vsalt),
        vaultKey=vk.hex(), tag=tag.hex(), encKey=ek.hex(), entryId=eid, iv=b64(iv), plaintext=pt.decode(), ciphertext=b64(ct), keyCheck=b64(kc))
# legacy v1 vector
pw="legacy master pw 123"; salt=bytes(range(32,48)); iv=bytes(range(90,102))
k = PBKDF2HMAC(algorithm=hashes.SHA256(), length=32, salt=salt, iterations=600000).derive(pw.encode())
pt=b'{"title":"Old","username":"o","password":"old-pass"}'
out["v1"] = dict(password=pw, salt=b64(salt), iv=b64(iv), ciphertext=b64(AESGCM(k).encrypt(iv, pt, None)), plaintext=pt.decode())
print(json.dumps(out, indent=1))

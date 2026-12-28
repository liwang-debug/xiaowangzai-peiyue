//! 读这台电脑自己的情况：计算机名、系统版本、硬件指纹、Premiere 有没有在运行。只读，不改任何东西。
use windows_sys::Win32::{
    Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
    Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW, VS_FIXEDFILEINFO},
    System::{
        Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS},
        Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD, RRF_RT_REG_SZ},
        SystemInformation::{ComputerNamePhysicalDnsHostname, GetComputerNameExW, GetSystemFirmwareTable},
        Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION},
    },
};
fn wide(s: &str) -> Vec<u16> { s.encode_utf16().chain(Some(0)).collect() }
fn text(b: &[u16]) -> String { String::from_utf16_lossy(&b[..b.iter().position(|&c| c == 0).unwrap_or(b.len())]) }
/// 读 HKLM 里的一个字符串，读不到就是空
pub fn reg(path: &str, name: &str) -> String {
    let mut buf = [0u16; 200];
    let mut n = 400;
    let rc = unsafe { RegGetValueW(HKEY_LOCAL_MACHINE, wide(path).as_ptr(), wide(name).as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut n) };
    if rc == 0 { text(&buf) } else { String::new() }
}
fn reg_number(path: &str, name: &str) -> u32 {
    let (mut v, mut n) = (0u32, 4);
    let rc = unsafe { RegGetValueW(HKEY_LOCAL_MACHINE, wide(path).as_ptr(), wide(name).as_ptr(), RRF_RT_REG_DWORD, std::ptr::null_mut(), (&mut v as *mut u32).cast(), &mut n) };
    if rc == 0 { v } else { 0 }
}
/// 计算机名称
pub fn host() -> String {
    let mut buf = [0u16; 256];
    let mut n = 256;
    if unsafe { GetComputerNameExW(ComputerNamePhysicalDnsHostname, buf.as_mut_ptr(), &mut n) } == 0 { return String::new(); }
    text(&buf)
}
/// （操作系统，系统版本），例如（Windows 11 Home，24H2 · 26100.1234）
pub fn system() -> (String, String) {
    const KEY: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";
    let build = reg(KEY, "CurrentBuild");
    (os_name(&reg(KEY, "ProductName"), build.parse().unwrap_or(0)), format!("{} · {build}.{}", reg(KEY, "DisplayVersion"), reg_number(KEY, "UBR")))
}
/// Windows 11 的注册表里仍写着 Windows 10，要按内部版本号认
fn os_name(product: &str, build: u32) -> String {
    if build >= 22000 { product.replace("Windows 10", "Windows 11") } else { product.into() }
}
/// 主板编号的单向指纹，掺了设备编号，看不出也还原不了原来的编号。读不到或是厂商没填的通用值就是空
pub fn seal(id: &str) -> String {
    use sha2::{Digest, Sha256};
    let Some(uuid) = board() else { return String::new() };
    let mut h = Sha256::new();
    h.update(b"ax-seal/");
    h.update(id.as_bytes());
    h.update(uuid);
    h.finalize().iter().take(8).map(|v| format!("{v:02x}")).collect()
}
fn board() -> Option<[u8; 16]> {
    const RSMB: u32 = u32::from_be_bytes(*b"RSMB");
    let size = unsafe { GetSystemFirmwareTable(RSMB, 0, std::ptr::null_mut(), 0) };
    if size == 0 || size > 1 << 20 { return None; }
    let mut buf = vec![0u8; size as usize];
    let got = unsafe { GetSystemFirmwareTable(RSMB, 0, buf.as_mut_ptr(), size) };
    if got == 0 || got > size { return None; }
    board_id(buf.get(8..got as usize)?)
}
fn board_id(mut t: &[u8]) -> Option<[u8; 16]> {
    while t.len() >= 4 {
        let (kind, len) = (t[0], t[1] as usize);
        if len < 4 || len > t.len() { return None; }
        if kind == 1 {
            let id: [u8; 16] = t.get(8..24).filter(|_| len >= 24)?.try_into().ok()?;
            // 全 0、全 F，以及廉价主板共用的 03000200-0400-0500-…
            let generic = id.iter().all(|&b| b == id[0]) || id[..8] == [0, 2, 0, 3, 0, 4, 0, 5];
            return (!generic).then_some(id);
        }
        // 后面跟着若干字符串，以两个 0 结尾
        let end = t[len..].windows(2).position(|w| w == [0, 0])?;
        t = &t[len + end + 2..];
    }
    None
}
/// 正在运行的 Premiere 版本；没运行是 None，运行着但读不到版本是空字符串
pub fn premiere() -> Option<String> {
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE { return None; }
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        let mut pid = None;
        let mut more = Process32FirstW(snap, &mut e) != 0;
        while more {
            if text(&e.szExeFile).eq_ignore_ascii_case("Adobe Premiere Pro.exe") { pid = Some(e.th32ProcessID); break; }
            more = Process32NextW(snap, &mut e) != 0;
        }
        CloseHandle(snap);
        pid.map(|pid| file_version(pid).unwrap_or_default())
    }
}
unsafe fn file_version(pid: u32) -> Option<String> {
    let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
    if process.is_null() { return None; }
    let mut path = [0u16; 1024];
    let mut n = 1023;
    let ok = QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut n);
    CloseHandle(process);
    if ok == 0 { return None; }
    let size = GetFileVersionInfoSizeW(path.as_ptr(), std::ptr::null_mut());
    if size == 0 { return None; }
    let mut data = vec![0u8; size as usize];
    if GetFileVersionInfoW(path.as_ptr(), 0, size, data.as_mut_ptr().cast()) == 0 { return None; }
    let mut info = std::ptr::null_mut();
    let mut len = 0;
    if VerQueryValueW(data.as_ptr().cast(), wide("\\").as_ptr(), &mut info, &mut len) == 0 || (len as usize) < std::mem::size_of::<VS_FIXEDFILEINFO>() { return None; }
    let v = std::ptr::read_unaligned(info as *const VS_FIXEDFILEINFO);
    Some(format!("{}.{}.{}", v.dwFileVersionMS >> 16, v.dwFileVersionMS & 0xffff, v.dwFileVersionLS >> 16))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_this_computer() {
        assert_eq!(os_name("Windows 10 Pro", 26100), "Windows 11 Pro");
        assert_eq!(os_name("Windows 10 Pro", 19045), "Windows 10 Pro");
        assert!(!host().is_empty() && system().0.contains("Windows"));
        // 先跳过一条别的记录（带两个字符串），再读到主板编号
        let mut t = vec![0u8, 4, 0, 0, b'A', 0, b'B', 0, 0];
        let mut one = vec![1u8, 27, 0, 0, 0, 0, 0, 0];
        one.extend(1..=16u8);
        one.extend([0; 3]);
        t.extend(&one);
        t.extend([0, 0]);
        assert_eq!(board_id(&t).unwrap()[..3], [1, 2, 3]);
        for i in 17..33 { t[i] = 0xff; }
        assert!(board_id(&t).is_none() && board_id(&[1, 200, 0, 0]).is_none());
        // 指纹跟着设备编号变，两次读要一样
        let (a, b) = (seal("a"), seal("b"));
        assert!(a == seal("a") && (a.is_empty() || (a.len() == 16 && a != b)));
    }
}

//! 把文字放进系统剪贴板：Premiere 面板自己没有剪贴板权限，由后台代写。只写不读。
use windows_sys::Win32::Foundation::GlobalFree;
use windows_sys::Win32::System::DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData};
use windows_sys::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

const UNICODE_TEXT: u32 = 13;

pub fn copy(text: &str) -> Result<(), String> {
    if text.trim().is_empty() || text.contains('\0') { return Err("没有可复制的文字。".into()); }
    if text.len() > 20_000 { return Err("文字太长，没有复制。".into()); }
    let wide: Vec<u16> = text.replace("\r\n", "\n").replace('\n', "\r\n").encode_utf16().chain([0]).collect();
    unsafe {
        // 别的程序可能正占着剪贴板，等一小会儿
        if !(0..20).any(|n| { if n > 0 { std::thread::sleep(std::time::Duration::from_millis(25)); } OpenClipboard(std::ptr::null_mut()) != 0 }) {
            return Err("剪贴板正被别的程序占用，请再点一次。".into());
        }
        let memory = GlobalAlloc(GMEM_MOVEABLE, wide.len() * 2);
        let place = if memory.is_null() { std::ptr::null_mut() } else { GlobalLock(memory) as *mut u16 };
        let mut done = false;
        if !place.is_null() {
            std::ptr::copy_nonoverlapping(wide.as_ptr(), place, wide.len());
            GlobalUnlock(memory);
            done = EmptyClipboard() != 0 && !SetClipboardData(UNICODE_TEXT, memory as _).is_null();   // 成功后内存归系统
        }
        if !done && !memory.is_null() { GlobalFree(memory); }
        CloseClipboard();
        if done { Ok(()) } else { Err("没能写入剪贴板，请再点一次。".into()) }
    }
}

#[cfg(test)]
mod tests {
    use windows_sys::Win32::System::DataExchange::{CloseClipboard, GetClipboardData, OpenClipboard};
    use windows_sys::Win32::System::Memory::GlobalLock;
    use windows_sys::Win32::System::StationsAndDesktops::{CreateDesktopW, CreateWindowStationW, SetProcessWindowStation, SetThreadDesktop};

    // 单独跑：换到一个隔离的窗口站，那里有自己的剪贴板，不碰用户的
    #[test]
    #[ignore]
    fn writes_text() {
        unsafe {
            let station = CreateWindowStationW(std::ptr::null(), 0, 0x037F, std::ptr::null());
            assert!(!station.is_null() && SetProcessWindowStation(station) != 0, "没有隔离成功，不继续");
            let name: Vec<u16> = "axtest\0".encode_utf16().collect();
            let desk = CreateDesktopW(name.as_ptr(), std::ptr::null(), std::ptr::null(), 0, 0x01FF, std::ptr::null());
            assert!(!desk.is_null() && SetThreadDesktop(desk) != 0, "没有隔离成功，不继续");
            super::copy("dark pulse\n宗师归来").unwrap();
            assert!(super::copy(" ").is_err());
            assert!(OpenClipboard(std::ptr::null_mut()) != 0);
            let p = GlobalLock(GetClipboardData(13) as _) as *const u16;
            let n = (0..).take_while(|&i| *p.add(i) != 0).count();
            assert_eq!(String::from_utf16_lossy(std::slice::from_raw_parts(p, n)), "dark pulse\r\n宗师归来");
            CloseClipboard();
        }
    }
}

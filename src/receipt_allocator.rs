use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

pub struct ReceiptAllocator;
static ENABLED: AtomicBool = AtomicBool::new(false);
static USED: AtomicUsize = AtomicUsize::new(0);
const LIMIT: usize = 512 * 1024 * 1024;

impl ReceiptAllocator {
    #[doc(hidden)]
    pub fn enable_budget(&self) {
        ENABLED.store(true, Ordering::SeqCst);
    }
}

fn reserve(size: usize) -> bool {
    USED.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |used| {
        let next = used.checked_add(size)?;
        (!ENABLED.load(Ordering::SeqCst) || next <= LIMIT).then_some(next)
    })
    .is_ok()
}

// System owns every returned allocation; the counter bounds live Rust heap bytes
// in the parser process, including PDF decompression buffers.
unsafe impl GlobalAlloc for ReceiptAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if !reserve(layout.size()) {
            return std::ptr::null_mut();
        }
        let pointer = unsafe { System.alloc(layout) };
        if pointer.is_null() {
            USED.fetch_sub(layout.size(), Ordering::SeqCst);
        }
        pointer
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        unsafe { System.dealloc(pointer, layout) };
        USED.fetch_sub(layout.size(), Ordering::SeqCst);
    }

    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        let growth = size.saturating_sub(layout.size());
        if !reserve(growth) {
            return std::ptr::null_mut();
        }
        let next = unsafe { System.realloc(pointer, layout, size) };
        if next.is_null() {
            USED.fetch_sub(growth, Ordering::SeqCst);
        } else if size < layout.size() {
            USED.fetch_sub(layout.size() - size, Ordering::SeqCst);
        }
        next
    }
}

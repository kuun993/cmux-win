//! The job owns this helper and everything it launches, including descendants
//! that detach from ConPTY. The service remains outside this terminal's job.
use std::io;
use std::mem::size_of;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::null;
use std::thread;
use windows_sys::Win32::System::{
    JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    },
    Threading::{
        GetCurrentProcess, OpenProcess, WaitForSingleObject, INFINITE, PROCESS_SYNCHRONIZE,
    },
};

pub fn supervise(parent_pid: u32) -> io::Result<()> {
    // SAFETY: the handles are newly created and non-inheritable. The system
    // copies the limits during SetInformationJobObject. Only wait on the
    // service handle, which stays open until the watching thread exits.
    unsafe {
        let job = CreateJobObjectW(null(), null());
        if job.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(job);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) == 0
            || AssignProcessToJobObject(job.as_raw_handle(), GetCurrentProcess()) == 0
        {
            return Err(io::Error::last_os_error());
        }
        // Keep the last job handle until process teardown, including when
        // The service forcibly ends a helper blocked on a full ConPTY pipe.
        std::mem::forget(job);

        let parent = OpenProcess(PROCESS_SYNCHRONIZE, 0, parent_pid);
        if parent.is_null() {
            return Err(io::Error::last_os_error());
        }
        let parent = OwnedHandle::from_raw_handle(parent);
        thread::spawn(move || {
            WaitForSingleObject(parent.as_raw_handle(), INFINITE);
            std::process::exit(1);
        });
    }
    Ok(())
}

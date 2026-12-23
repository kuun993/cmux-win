//! The job owns this helper and everything it launches, including descendants
//! that detach from ConPTY. The service remains outside this terminal's job.
use std::io;
use std::mem::size_of;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::null;
use std::thread;
use windows_sys::Win32::System::{
    JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectBasicAccountingInformation,
        JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    },
    Threading::{
        GetCurrentProcess, OpenProcess, WaitForSingleObject, INFINITE, PROCESS_SYNCHRONIZE,
    },
};

pub fn supervise(parent_pid: u32) -> io::Result<&'static OwnedHandle> {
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
        let job = Box::leak(Box::new(job));

        let parent = OpenProcess(PROCESS_SYNCHRONIZE, 0, parent_pid);
        if parent.is_null() {
            return Err(io::Error::last_os_error());
        }
        let parent = OwnedHandle::from_raw_handle(parent);
        thread::spawn(move || {
            WaitForSingleObject(parent.as_raw_handle(), INFINITE);
            std::process::exit(1);
        });
        Ok(job)
    }
}

pub fn active_count(job: &OwnedHandle) -> Option<u32> {
    let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
    // SAFETY: the helper owns this job for its lifetime. Query only its aggregate
    // counters, without walking the machine's process list or reading commands.
    let ok = unsafe {
        QueryInformationJobObject(
            job.as_raw_handle(),
            JobObjectBasicAccountingInformation,
            (&raw mut info).cast(),
            size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(info.ActiveProcesses)
}

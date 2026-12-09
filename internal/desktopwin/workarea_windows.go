//go:build windows

package desktopwin

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	monitorDefaultToPrimary = 1
	mdtEffectiveDPI         = 0
	logPixelsX              = 88
	logPixelsY              = 90
)

type winRect struct {
	Left   int32
	Top    int32
	Right  int32
	Bottom int32
}

type winMonitorInfo struct {
	CbSize    uint32
	RcMonitor winRect
	RcWork    winRect
	DwFlags   uint32
}

var (
	modUser32             = windows.NewLazySystemDLL("user32.dll")
	modShcore             = windows.NewLazySystemDLL("shcore.dll")
	modGdi32              = windows.NewLazySystemDLL("gdi32.dll")
	procMonitorFromWindow = modUser32.NewProc("MonitorFromWindow")
	procGetMonitorInfoW   = modUser32.NewProc("GetMonitorInfoW")
	procGetDC             = modUser32.NewProc("GetDC")
	procReleaseDC         = modUser32.NewProc("ReleaseDC")
	procGetDpiForMonitor  = modShcore.NewProc("GetDpiForMonitor")
	procGetDeviceCaps     = modGdi32.NewProc("GetDeviceCaps")
)

func queryMonitorDPI(hMon uintptr) (uint32, uint32) {
	if procGetDpiForMonitor.Find() == nil {
		var dpiX, dpiY uint32
		hr, _, _ := procGetDpiForMonitor.Call(
			hMon,
			uintptr(mdtEffectiveDPI),
			uintptr(unsafe.Pointer(&dpiX)),
			uintptr(unsafe.Pointer(&dpiY)),
		)
		if hr == 0 && dpiX > 0 && dpiY > 0 {
			return dpiX, dpiY
		}
	}
	if procGetDC.Find() == nil && procGetDeviceCaps.Find() == nil {
		hdc, _, _ := procGetDC.Call(0)
		if hdc != 0 {
			defer procReleaseDC.Call(0, hdc)
			x, _, _ := procGetDeviceCaps.Call(hdc, uintptr(logPixelsX))
			y, _, _ := procGetDeviceCaps.Call(hdc, uintptr(logPixelsY))
			if x > 0 && y > 0 {
				return uint32(x), uint32(y)
			}
		}
	}
	return 96, 96
}

// PrimaryWorkArea returns the primary Windows monitor's usable work area
// (RcWork, automatically excluding the taskbar on any edge) in 96-DPI logical pixels.
func PrimaryWorkArea() (WorkArea, bool) {
	if procMonitorFromWindow.Find() != nil || procGetMonitorInfoW.Find() != nil {
		return WorkArea{}, false
	}
	// Passing NULL hwnd with MONITOR_DEFAULTTOPRIMARY avoids struct-by-value ABI differences.
	hMon, _, _ := procMonitorFromWindow.Call(0, uintptr(monitorDefaultToPrimary))
	if hMon == 0 {
		return WorkArea{}, false
	}
	var info winMonitorInfo
	info.CbSize = uint32(unsafe.Sizeof(info))
	ok, _, _ := procGetMonitorInfoW.Call(hMon, uintptr(unsafe.Pointer(&info)))
	if ok == 0 {
		return WorkArea{}, false
	}
	physW := int(info.RcWork.Right - info.RcWork.Left)
	physH := int(info.RcWork.Bottom - info.RcWork.Top)
	if physW <= 0 || physH <= 0 {
		return WorkArea{}, false
	}
	dpiX, dpiY := queryMonitorDPI(hMon)
	return WorkArea{
		Width:  PhysicalToLogicalFloor(physW, dpiX),
		Height: PhysicalToLogicalFloor(physH, dpiY),
	}, true
}

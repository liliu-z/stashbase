; The signed installer bytes are identical for every download. A first-party
; opaque ticket may appear in its filename. Copy only a validated ticket into
; resources, where the host can read it on first launch.
!macro customInstall
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  StrCpy $R0 "$EXEFILE"
  StrLen $R1 $R0
  StrCpy $R2 0
  stashbase_attr_scan:
    IntCmp $R2 $R1 stashbase_attr_done 0 stashbase_attr_done
    StrCpy $R3 $R0 9 $R2
    StrCmp $R3 "--sbattr-" stashbase_attr_found
    IntOp $R2 $R2 + 1
    Goto stashbase_attr_scan
  stashbase_attr_found:
    IntOp $R2 $R2 + 9
    StrCpy $R3 $R0 32 $R2
    StrLen $R4 $R3
    IntCmp $R4 32 0 stashbase_attr_done stashbase_attr_done
    StrCpy $R4 0
  stashbase_attr_validate:
    IntCmp $R4 32 stashbase_attr_write 0 stashbase_attr_done
    StrCpy $R5 $R3 1 $R4
    StrCpy $R6 0
  stashbase_attr_hex:
    IntCmp $R6 16 stashbase_attr_done 0 stashbase_attr_done
    StrCpy $R2 "0123456789abcdef" 1 $R6
    StrCmpS $R5 $R2 stashbase_attr_next
    IntOp $R6 $R6 + 1
    Goto stashbase_attr_hex
  stashbase_attr_next:
    IntOp $R4 $R4 + 1
    Goto stashbase_attr_validate
  stashbase_attr_write:
    ; An update without a ticket leaves any existing handoff alone.
    ClearErrors
    FileOpen $R0 "$INSTDIR\resources\stashbase-download-id" w
    IfErrors stashbase_attr_done
    FileWrite $R0 $R3
    FileClose $R0
  stashbase_attr_done:
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

package main

import (
	"anchat/serverless/introvoprf"
	oh "anchat/serverless/oramahost"
)

// glogCrypto is the group-log token family and the set-key check this function
// uses (oh.GlogPrimitives): introvoprf's POPRF family, named in THIS ONE LINE.
// This file is the same in every group-log function that takes tokens
// (tests/specs/glog-functions.test.ts holds them equal).
var glogCrypto oh.GlogPrimitives = introvoprf.GlogFamily{}

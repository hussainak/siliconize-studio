# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Hussain Khan and contributors
"""Multiply-accumulate step used for the schematic fixtures (one multiplier block and an adder)."""

from siliconize import SInt


def mac(a: SInt[6], b: SInt[6], acc: SInt[8]) -> SInt[13]:
    return acc + a * b

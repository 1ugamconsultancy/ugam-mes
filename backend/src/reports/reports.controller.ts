import { Controller, Get, Put, Body, Param, Query, Res, UseGuards } from '@nestjs/common';
import { AuthGuard } from '../auth/auth.guard';
import { Roles, UserRole } from '../auth/roles.decorator';
import { ReportsService } from './reports.service';
import { ReportPdfService } from './report-pdf.service';
import { ShiftsService } from './shifts.service';

const REPORT_ROLES: UserRole[] = ['PRODUCTION_MANAGER', 'SUPERVISOR', 'QUALITY_ENGINEER', 'ADMIN'];

@Controller('reports')
@UseGuards(AuthGuard)
export class ReportsController {
  constructor(private reports: ReportsService, private pdf: ReportPdfService) {}

  @Roles(...REPORT_ROLES)
  @Get('options')
  options() { return this.reports.options(); }

  @Roles(...REPORT_ROLES)
  @Get(':type')
  async run(@Param('type') type: string, @Query() q: any) {
    const result = await this.reports.generate(type, q);
    await this.reports.audit('REPORT_GENERATED', result.meta.reportId, type, q);
    return result;
  }

  @Roles(...REPORT_ROLES)
  @Get(':type/pdf')
  async exportPdf(@Param('type') type: string, @Query() q: any, @Res() res: any) {
    const result = await this.reports.generate(type, q);
    const buffer = this.pdf.render(result);
    await this.reports.audit('REPORT_PDF_EXPORTED', result.meta.reportId, type, q);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=${result.meta.reportId}.pdf`);
    res.send(buffer);
  }
}

@Controller('shifts')
@UseGuards(AuthGuard)
export class ShiftsController {
  constructor(private shifts: ShiftsService) {}

  @Roles(...REPORT_ROLES)
  @Get()
  get() { return this.shifts.get(); }

  /** Only a plant Administrator may change the plant's shift pattern. */
  @Roles('ADMIN')
  @Put()
  save(@Body() body: any) { return this.shifts.save({ shifts: body?.shifts }); }
}

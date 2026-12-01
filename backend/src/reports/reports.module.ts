import { Module } from '@nestjs/common';
import { ReportsController, ShiftsController } from './reports.controller';
import { ReportsService } from './reports.service';
import { ReportPdfService } from './report-pdf.service';
import { ShiftsService } from './shifts.service';

@Module({
  controllers: [ReportsController, ShiftsController],
  providers: [ReportsService, ReportPdfService, ShiftsService],
})
export class ReportsModule {}
